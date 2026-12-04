const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const ConfigManager = require('./configManager');

const NOTIFY_FLAGS = [
  'notified7d',
  'notified3d',
  'notified1d',
  'notified3h',
  'notified1h',
  'notifiedOverdue'
];

const TIER_WINDOWS = [
  { key: 'notified7d', minMin: 4320, maxMin: 10080, label: 'H-7 (minggu depan)', priorities: ['critical'] },
  { key: 'notified3d', minMin: 1440, maxMin: 4320, label: 'H-3', priorities: ['high', 'critical'] },
  { key: 'notified1d', minMin: 180, maxMin: 1440, label: 'besok (H-1)', priorities: ['low', 'medium', 'high', 'critical'] },
  { key: 'notified3h', minMin: 60, maxMin: 180, label: '≤3 jam lagi', priorities: ['low', 'medium', 'high', 'critical'] },
  { key: 'notified1h', minMin: 0, maxMin: 60, label: '≤1 jam lagi', priorities: ['medium', 'high', 'critical'] }
];

function inferPriority(title = '', description = '') {
  const text = `${title} ${description}`;
  if (/(uas|uts|sidang|skripsi|final|rabes|ujian|proyek besar|project akhir)/i.test(text)) return 'critical';
  if (/(demo|presentasi|deadline|fix|kumpul|qc|submission|laporan|pitching|revisi)/i.test(text)) return 'high';
  return 'medium';
}

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

class TaskManager extends EventEmitter {
  constructor(storagePath) {
    super();
    this.storagePath = storagePath || path.join(__dirname, '../../tasks.json');
    this.tasks = [];
    this.checkInterval = null;
    this.loadTasks();
    this.startDeadlineChecker();
  }

  loadTasks() {
    try {
      if (fs.existsSync(this.storagePath)) {
        const raw = fs.readFileSync(this.storagePath, 'utf8');
        this.tasks = JSON.parse(raw);
      } else {
        // Default sample tasks to immediately show the power of the task manager
        const now = new Date();
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const nextWeek = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);

        this.tasks = [
          {
            id: 'task-1',
            title: 'Selesaikan Desain UI & Wireframe',
            date: ymd(now),
            time: '17:00',
            priority: 'high',
            completed: false,
            createdAt: now.toISOString()
          },
          {
            id: 'task-2',
            title: 'Review Catatan Meeting & Follow-up',
            date: ymd(tomorrow),
            time: '10:00',
            priority: 'medium',
            completed: false,
            createdAt: now.toISOString()
          },
          {
            id: 'task-3',
            title: 'Weekly Sprint Retrospective',
            date: ymd(nextWeek),
            time: '14:00',
            priority: 'low',
            completed: false,
            createdAt: now.toISOString()
          }
        ];
        this.saveToFile();
      }
    } catch (err) {
      console.warn('[TaskManager] Failed to load tasks:', err.message);
      this.tasks = [];
    }
  }

  saveToFile() {
    try {
      fs.writeFileSync(this.storagePath, JSON.stringify(this.tasks, null, 2), 'utf8');
    } catch (err) {
      console.error('[TaskManager] Failed to save tasks:', err.message);
    }
  }

  getTasks() {
    return this.tasks;
  }

  addTask(taskData) {
    const newTask = {
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: taskData.title || 'Tugas Baru',
      description: typeof taskData.description === 'string' ? taskData.description.trim() : '',
      date: taskData.date || ymd(new Date()),
      time: taskData.time || '18:00',
      priority: taskData.priority || 'medium',
      completed: false,
      fromMeeting: !!taskData.fromMeeting,
      createdAt: new Date().toISOString()
    };
    this.tasks.push(newTask);
    this.saveToFile();
    return newTask;
  }

  toggleTask(id) {
    const task = this.tasks.find((t) => t.id === id);
    if (task) {
      task.completed = !task.completed;
      this.saveToFile();
      return task;
    }
    return null;
  }

  updateTask(id, updates) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return null;

    const scheduleChanged =
      (updates.date && updates.date !== task.date) ||
      (updates.time && updates.time !== task.time) ||
      (updates.priority && updates.priority !== task.priority);

    if (typeof updates.title === 'string' && updates.title.trim()) {
      task.title = updates.title.trim();
    }
    if (typeof updates.description === 'string') {
      task.description = updates.description.trim();
    }
    if (updates.date) task.date = updates.date;
    if (updates.time) task.time = updates.time;
    if (updates.priority) task.priority = updates.priority;

    if (scheduleChanged) {
      NOTIFY_FLAGS.forEach((f) => { task[f] = false; });
    }

    this.saveToFile();
    return task;
  }

  deleteTask(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx !== -1) {
      const removed = this.tasks.splice(idx, 1)[0];
      this.saveToFile();
      return removed;
    }
    return null;
  }

  mergeGoogleCalendarEvents(gcalEvents = []) {
    const existingByUid = new Map();
    this.tasks.forEach((t) => {
      if (t.fromGCal && t.gcalUid) existingByUid.set(t.gcalUid, t);
    });

    const localTasks = this.tasks.filter((t) => !t.fromGCal);
    const mergedGCal = gcalEvents.map((ev) => {
      const prev = existingByUid.get(ev.gcalUid);
      const prevDesc =
        prev && prev.description && prev.description.trim() !== 'This is an event reminder'
          ? prev.description
          : '';
      const nextTime = ev.time || '09:00';
      const scheduleChanged = prev ? prev.date !== ev.date || (prev.time || '09:00') !== nextTime : false;
      const flags = {};
      NOTIFY_FLAGS.forEach((f) => {
        flags[f] = prev && !scheduleChanged ? !!prev[f] : false;
      });
      return {
        id: prev ? prev.id : 'gcal-' + Buffer.from(ev.gcalUid).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 14),
        title: ev.title,
        description: ev.description || prevDesc,
        date: ev.date,
        time: nextTime,
        priority: prev ? prev.priority : inferPriority(ev.title, ev.description),
        completed: prev ? !!prev.completed : false,
        ...flags,
        fromGCal: true,
        gcalUid: ev.gcalUid,
        createdAt: prev ? prev.createdAt : new Date().toISOString()
      };
    });

    this.tasks = [...localTasks, ...mergedGCal];
    this.saveToFile();
    return { count: mergedGCal.length, tasks: this.tasks };
  }

  startDeadlineChecker() {
    if (this.checkInterval) clearInterval(this.checkInterval);
    // Check every 60 seconds
    this.checkInterval = setInterval(() => {
      this.checkDeadlines();
    }, 60000);
  }

  checkDeadlines() {
    const now = new Date();
    const tierBuckets = new Map();
    const overdueTasks = [];

    this.tasks.forEach((t) => {
      if (t.completed || !t.date) return;

      const dueDateTime = new Date(`${t.date}T${t.time || '23:59'}:00`);
      if (isNaN(dueDateTime.getTime())) return;
      const diffMinutes = Math.round((dueDateTime.getTime() - now.getTime()) / 60000);
      const prio = t.priority || 'medium';

      if (diffMinutes <= 0 && diffMinutes >= -1440 && !t.notifiedOverdue) {
        t.notifiedOverdue = true;
        overdueTasks.push(t);
        return;
      }

      if (diffMinutes > 0) {
        const matched = TIER_WINDOWS.find(
          (w) => diffMinutes > w.minMin && diffMinutes <= w.maxMin && w.priorities.includes(prio)
        );
        if (matched && !t[matched.key]) {
          t[matched.key] = true;
          if (!tierBuckets.has(matched.key)) {
            tierBuckets.set(matched.key, { tier: matched, items: [] });
          }
          tierBuckets.get(matched.key).items.push({ task: t, diffMinutes });
        }
      }
    });

    if (!tierBuckets.size && !overdueTasks.length) return false;
    this.saveToFile();

    const en = ConfigManager.getLanguage() === 'en';
    const tierEn = {
      notified7d: 'in 7 days',
      notified3d: 'in 3 days',
      notified1d: 'tomorrow (D-1)',
      notified3h: 'in ≤3 hours',
      notified1h: 'in ≤1 hour'
    };
    const formatTitles = (list) => {
      const shown = list.slice(0, 3).map((t) => `"${t.title}"`).join(', ');
      return list.length > 3 ? `${shown}, +${list.length - 3} ${en ? 'more' : 'lainnya'}` : shown;
    };

    const messages = [];
    let totalCount = 0;

    tierBuckets.forEach(({ tier, items }) => {
      totalCount += items.length;
      const lbl = en ? tierEn[tier.key] : tier.label;
      if (items.length === 1) {
        const { task, diffMinutes } = items[0];
        const when = tier.key === 'notified1h'
          ? (en ? `in ${diffMinutes} min` : `${diffMinutes} menit lagi`)
          : lbl;
        messages.push(en ? `Task "${task.title}" due ${when}` : `Tugas "${task.title}" deadline ${when}`);
      } else {
        messages.push(
          en
            ? `${items.length} tasks due ${lbl} (${formatTitles(items.map((i) => i.task))})`
            : `${items.length} tugas ${lbl} (${formatTitles(items.map((i) => i.task))})`
        );
      }
    });

    if (overdueTasks.length === 1) {
      totalCount += 1;
      messages.push(
        en
          ? `"${overdueTasks[0].title}" is past its deadline`
          : `"${overdueTasks[0].title}" sudah lewat deadline`
      );
    } else if (overdueTasks.length > 1) {
      totalCount += overdueTasks.length;
      messages.push(
        en
          ? `${overdueTasks.length} overdue tasks today (${formatTitles(overdueTasks)})`
          : `${overdueTasks.length} tugas lewat deadline hari ini (${formatTitles(overdueTasks)})`
      );
    }

    const combined =
      messages.length === 1
        ? `${messages[0]}! 👻⏰`
        : `${en ? 'Schedule reminder' : 'Pengingat jadwal'}: ${messages.join(' • ')}! 👻⏰`;

    this.emit('reminder', {
      count: totalCount,
      message: combined,
      type: overdueTasks.length ? 'overdue' : 'urgent'
    });
    return true;
  }

  emitDailyBriefing() {
    const en = ConfigManager.getLanguage() === 'en';
    const now = new Date();
    const todayStr = ymd(now);
    const tomorrowStr = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));

    const todayTasks = [];
    const tomorrowTasks = [];
    const upcomingMajor = [];

    this.tasks.forEach((t) => {
      if (t.completed || !t.date) return;
      if (t.date === todayStr) {
        todayTasks.push(t);
      } else if (t.date === tomorrowStr) {
        tomorrowTasks.push(t);
      } else {
        const due = new Date(`${t.date}T${t.time || '23:59'}:00`);
        const daysLeft = Math.ceil((due.getTime() - now.getTime()) / 86400000);
        if ((t.priority === 'critical' && daysLeft > 1 && daysLeft <= 7) || (t.priority === 'high' && daysLeft > 1 && daysLeft <= 3)) {
          upcomingMajor.push({ task: t, daysLeft });
        }
      }
    });

    if (!todayTasks.length && !tomorrowTasks.length && !upcomingMajor.length) return false;

    const preview = (list) => {
      const names = list.slice(0, 2).map((t) => `"${t.title}"`).join(', ');
      return list.length > 2 ? `${names}, +${list.length - 2} ${en ? 'more' : 'lainnya'}` : names;
    };

    const parts = [];
    if (todayTasks.length) {
      parts.push(
        en
          ? `${todayTasks.length} today (${preview(todayTasks)})`
          : `hari ini ${todayTasks.length} tugas (${preview(todayTasks)})`
      );
    }
    if (tomorrowTasks.length) {
      parts.push(
        en
          ? `${tomorrowTasks.length} tomorrow (${preview(tomorrowTasks)})`
          : `besok ${tomorrowTasks.length} deadline (${preview(tomorrowTasks)})`
      );
    }
    if (upcomingMajor.length) {
      const first = upcomingMajor.sort((a, b) => a.daysLeft - b.daysLeft)[0];
      parts.push(
        en
          ? `major deadline in ${first.daysLeft}d: "${first.task.title}"`
          : `tugas besar H-${first.daysLeft}: "${first.task.title}"`
      );
    }

    this.emit('reminder', {
      count: todayTasks.length + tomorrowTasks.length + upcomingMajor.length,
      message: `${en ? 'Daily briefing' : 'Rekap jadwal'}: ${parts.join(' • ')}! 👻📋`,
      type: 'briefing'
    });
    return true;
  }
}

module.exports = TaskManager;
