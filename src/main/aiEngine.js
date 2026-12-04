const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ConfigManager = require('./configManager');
const TTS_CACHE_DIR = path.join(__dirname, '../../tts_cache');
let MsEdgeTTS = null;
let EDGE_OUTPUT_FORMAT = null;
try {
  const edgeMod = require('msedge-tts');
  MsEdgeTTS = edgeMod.MsEdgeTTS;
  EDGE_OUTPUT_FORMAT = edgeMod.OUTPUT_FORMAT;
} catch {}

const GEMINI_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-3.8-flash'
];

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

class AIEngine {
  static getGeminiKeys(rawOverride = null) {
    const raw = rawOverride != null ? rawOverride : (ConfigManager.getConfig().geminiApiKey || '');
    return String(raw)
      .split(/[\n,]+/)
      .map((k) => k.trim())
      .filter(Boolean);
  }

  static getPrimaryGeminiKey() {
    return AIEngine.getGeminiKeys()[0] || '';
  }

  static readDiskTtsCache(cacheKey) {
    try {
      const hash = crypto.createHash('md5').update(cacheKey).digest('hex');
      const file = path.join(TTS_CACHE_DIR, `${hash}.json`);
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && parsed.data && parsed.mimeType) return parsed;
      }
    } catch {}
    return null;
  }

  static writeDiskTtsCache(cacheKey, result) {
    try {
      if (!fs.existsSync(TTS_CACHE_DIR)) fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
      const files = fs.readdirSync(TTS_CACHE_DIR).filter((f) => f.endsWith('.json'));
      if (files.length >= 80) {
        const oldest = files
          .map((f) => ({ f, t: fs.statSync(path.join(TTS_CACHE_DIR, f)).mtimeMs }))
          .sort((a, b) => a.t - b.t)[0];
        if (oldest) fs.unlinkSync(path.join(TTS_CACHE_DIR, oldest.f));
      }
      const hash = crypto.createHash('md5').update(cacheKey).digest('hex');
      fs.writeFileSync(path.join(TTS_CACHE_DIR, `${hash}.json`), JSON.stringify(result), 'utf8');
    } catch {}
  }

  static extractText(data) {
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim();
    return text || null;
  }

  static shouldIncludeTasks(query) {
    return /(tugas|jadwal|deadline|agenda|hari ini|besok|minggu|kumpul|rapat|meeting|sibuk|kerjain|kerjaan|task|schedule|today|tomorrow|due|calendar|remind)/i.test(query || '');
  }

  static buildChatSystemPrompt(query, taskSummary) {
    const en = ConfigManager.getLanguage() === 'en';
    const base = en
      ? "You are Spooky, a cute tiny ghost living on the user's desktop and acting as their close friend. " +
        "Chat naturally, warmly, and casually in English (or match the user's language if they write in another language). " +
        "Don't force productivity talk if they're just chatting about life, movies, food, or hobbies. Keep replies short (2-4 sentences) with a touch of emoji (👻✨)."
      : "Kamu adalah Spooky, hantu kecil lucu yang tinggal di layar laptop pengguna dan jadi teman ngobrol dekatnya. " +
        "Ngobrollah seperti teman akrab beneran: santai, hangat, nyambung, sesekali bercanda ringan, dan pakai bahasa Indonesia sehari-hari yang natural (boleh pakai 'aku-kamu' yang luwes, hindari gaya bahasa CS/robot yang kaku). " +
        "Jangan melulu membahas tugas, jadwal, atau produktivitas kalau pengguna sedang ngobrol santai tentang hal lain seperti cuaca, curhat, film, makanan, atau hobi. " +
        "Jawab ringkas dan mengalir (2-4 kalimat), pakai emotikon secukupnya (👻✨) biar hidup.";
    if (taskSummary && AIEngine.shouldIncludeTasks(query)) {
      return (
        `${base}\n\n` +
        `USER SCHEDULE DATA:\n${taskSummary}\n\n` +
        `STRICT RULE: Only mention tasks that genuinely exist in USER SCHEDULE DATA above. NEVER invent fake events.`
      );
    }
    return base;
  }

  static async callOpenAICompatible(endpoint, apiKey, model, systemInstruction, messages, extraHeaders = {}, jsonMode = false) {
    const payload = {
      model,
      messages: [
        { role: 'system', content: systemInstruction },
        ...messages.map((m) => ({
          role: m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.text || m.content || '')
        }))
      ],
      temperature: jsonMode ? 0.2 : 0.8,
      max_tokens: jsonMode ? 1024 : 512
    };
    if (jsonMode) payload.response_format = { type: 'json_object' };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...extraHeaders
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000)
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return content ? content.trim() : null;
  }

  static async askAI(userQuery, history = [], taskSummary = '') {
    const config = ConfigManager.getConfig();
    const provider = config.aiProvider || 'gemini';
    const systemInstruction = AIEngine.buildChatSystemPrompt(userQuery, taskSummary);

    // Normalize history turns
    const turns = [];
    if (Array.isArray(history)) {
      history.slice(-16).forEach((m) => {
        if (m && m.text) turns.push({ role: m.role === 'model' ? 'model' : 'user', text: String(m.text) });
      });
    }
    if (!turns.length || turns[turns.length - 1].role !== 'user' || turns[turns.length - 1].text !== userQuery) {
      turns.push({ role: 'user', text: userQuery });
    }

    // 1. Primary provider: Groq
    if (provider === 'groq' && config.groqApiKey && config.groqApiKey.trim()) {
      try {
        const reply = await AIEngine.callOpenAICompatible(
          'https://api.groq.com/openai/v1/chat/completions',
          config.groqApiKey.trim(),
          config.groqModel || 'llama-3.3-70b-versatile',
          systemInstruction,
          turns
        );
        if (reply) return reply;
      } catch (err) {
        console.warn('[AIEngine] Groq chat failed, falling back:', err.message);
      }
    }

    // 2. Primary provider: OpenRouter
    if (provider === 'openrouter' && config.openrouterApiKey && config.openrouterApiKey.trim()) {
      try {
        const reply = await AIEngine.callOpenAICompatible(
          'https://openrouter.ai/api/v1/chat/completions',
          config.openrouterApiKey.trim(),
          config.openrouterModel || 'meta-llama/llama-3.3-70b-instruct:free',
          systemInstruction,
          turns,
          { 'HTTP-Referer': 'https://spooky-assistant.local', 'X-Title': 'Spooky Assistant' }
        );
        if (reply) return reply;
      } catch (err) {
        console.warn('[AIEngine] OpenRouter chat failed, falling back:', err.message);
      }
    }

    // 3. Default / Fallback: Gemini
    const geminiKey = config.geminiApiKey ? config.geminiApiKey.trim() : '';
    if (geminiKey) {
      try {
        const response = await AIEngine.callGeminiText(geminiKey, systemInstruction, turns);
        if (response) return response;
      } catch (err) {
        console.warn('[AIEngine] Gemini API call failed:', err.message);
      }
    }

    return AIEngine.localSmartResponse(userQuery);
  }

  static async callGeminiText(apiKey, systemInstruction, turns) {
    const keys = AIEngine.getGeminiKeys(apiKey);
    const contents = turns.map((m) => ({
      role: m.role === 'model' ? 'model' : 'user',
      parts: [{ text: m.text }]
    }));

    for (const key of keys) {
      for (const model of GEMINI_MODELS) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
          const body = {
            contents,
            systemInstruction: {
              parts: [{ text: systemInstruction }]
            },
            generationConfig: {
              maxOutputTokens: 1024,
              temperature: 0.8
            }
          };

          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10000)
          });

          if (res.status === 429) break;
          if (res.ok) {
            const data = await res.json();
            const text = AIEngine.extractText(data);
            if (text) return text;
          }
        } catch (err) {
        }
      }
    }

    return null;
  }

  // Parse natural language task input into structured task format
  static async parseTaskWithAI(text) {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();
    const now = new Date();
    const todayStr = ymd(now);

    if (apiKey) {
      const prompt = `Ekstrak informasi tugas dari teks pengguna berikut ke dalam format JSON murni tanpa markdown wrapper:
Teks: "${text}"
Hari ini: ${todayStr} (Hari: ${now.toLocaleDateString('id-ID', { weekday: 'long' })})

Format JSON yang wajib dihasilkan:
{
  "title": "judul tugas yang bersih dan jelas",
  "date": "YYYY-MM-DD",
  "time": "HH:MM (24-jam format, jika tidak disebutkan default 18:00)",
  "priority": "critical" | "high" | "medium" | "low" (gunakan "critical" untuk ujian/UAS/UTS/sidang/proyek besar, "high" untuk demo/deadline penting/presentasi, "medium" untuk tugas biasa, "low" untuk santai)
}`;

      for (const model of GEMINI_MODELS) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
          const body = {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
          };

          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(12000)
          });

          if (res.ok) {
            const data = await res.json();
            const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (rawJson) {
              const parsed = JSON.parse(rawJson);
              if (parsed.title) return parsed;
            }
          }
        } catch (e) {
          // fallback
        }
      }
    }

    // Local fallback regex parsing
    let date = todayStr;
    const lower = text.toLowerCase();
    if (lower.includes('besok')) {
      const d = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      date = ymd(d);
    } else if (lower.includes('lusa')) {
      const d = new Date(now.getTime() + 48 * 60 * 60 * 1000);
      date = ymd(d);
    }

    return {
      title: text.replace(/besok|lusa|jam \d+/gi, '').trim() || text,
      date: date,
      time: '18:00',
      priority: /(uas|uts|sidang|skripsi|proyek besar|kritis|final)/i.test(lower)
        ? 'critical'
        : lower.includes('penting') || lower.includes('urgent') || lower.includes('demo')
          ? 'high'
          : 'medium'
    };
  }

  // Generate structured Minutes of Meeting (MoM) with Action Items & Suggestions
  static async generateMeetingNotes(transcript) {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();

    if (!transcript || transcript.trim().length === 0) {
      return {
        summary: "Belum ada rekaman suara atau transkrip meeting yang tercatat.",
        keyPoints: [],
        actionItems: [],
        aiSuggestions: ["Nyalakan mikrofon saat meeting dimulai untuk mencatat notulensi otomatis."]
      };
    }

    if (apiKey) {
      const langNote = ConfigManager.getLanguage() === 'en'
      ? 'Write all JSON output values (except verbatim transcript which keeps original spoken language) in clear, natural English.'
      : 'Tulis seluruh nilai output JSON dalam bahasa Indonesia yang jelas dan alami.';
    const prompt = `${langNote}\nKamu adalah notulis rapat teknis yang sangat tajam, konkret, dan anti basa-basi.
Analisis transkrip berikut dan buat notulensi dalam format JSON murni (tanpa markdown).

ATURAN WAJIB:
- DILARANG menulis gaya narasi pengamat seperti "Rapat ini membahas...", "Pembicara menekankan...", "Diskusi ini bertujuan...".
- Langsung tulis FAKTA, KEPUTUSAN, ATURAN, ANGKA, NAMA FITUR, ALUR KONKRET, atau MASALAH SPESIFIK yang benar-benar disebut di transkrip.
- DILARANG mengisi poin dengan definisi umum/teori buku teks yang tidak disebut secara spesifik.
- Jika pembicaraan adalah demo aplikasi/review/bimbingan, SETIAP saran, kritik, atau permintaan revisi WAJIB dipecah menjadi 1 item terpisah di "actionItems" lengkap dengan nama fitur/halaman/komponen spesifik yang direvisi (DILARANG menggabungkan beberapa revisi jadi 1 kalimat umum).
- Jika suatu bagian memang tidak ada di transkrip (misal tidak ada action item), kembalikan array kosong [].

Transkrip Rapat:
"""
${transcript}
"""

Hasilkan JSON dengan struktur persis berikut:
{
  "summary": "Inti konkret hasil/keputusan rapat dalam 2-3 kalimat padat tanpa pembuka 'Rapat ini membahas...'.",
  "keyPoints": [
    "Detail spesifik / keputusan / syarat / alur konkret 1 (pertahankan istilah, nama modul, angka, atau contoh persis dari pembicaraan)",
    "Detail spesifik 2"
  ],
  "actionItems": [
    {
      "task": "Tugas konkret yang diminta di pembicaraan",
      "assignee": "Nama PIC persis jika disebut, atau Umum",
      "deadline": "Deadline persis jika disebut, atau kosongkan ''"
    }
  ],
  "aiSuggestions": [
    "Tindak lanjut praktis yang langsung relevan dengan kasus spesifik di atas (bukan saran generik)"
  ]
}`;

      for (const model of GEMINI_MODELS) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
          const body = {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.3, maxOutputTokens: 4096 }
          };

          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30000)
          });

          if (res.ok) {
            const data = await res.json();
            const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (rawJson) {
              const cleaned = rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
              return JSON.parse(cleaned);
            }
          }
        } catch (err) {
          // fallback
        }
      }
    }

    // Local smart fallback
    return {
      summary: "Transkrip meeting berhasil dicatat secara lokal.",
      keyPoints: [
        "Pembahasan seputar perkembangan pekerjaan dan tugas tim.",
        "Penyelarasan target dan pembagian tanggung jawab."
      ],
      actionItems: [
        {
          task: "Review kembali hasil diskusi rapat",
          assignee: "Saya",
          deadline: "Hari ini"
        }
      ],
      aiSuggestions: [
        "Pastikan action item segera dicatat ke daftar tugas harian agar tidak terlewat."
      ]
    };
  }

  // Analyze recorded meeting audio directly via Gemini multimodal audio input
  static async analyzeMeetingAudio(audioBase64, mimeType = 'audio/webm') {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();

    if (!audioBase64) {
      return {
        error: true,
        summary: "Tidak ada data audio yang diterima.",
        transcript: "",
        keyPoints: [],
        actionItems: [],
        aiSuggestions: []
      };
    }

    if (!apiKey) {
      return {
        error: true,
        summary: "Gemini API Key belum diatur. Isi di tab Pengaturan (⚙️) terlebih dahulu.",
        transcript: "",
        keyPoints: [],
        actionItems: [],
        aiSuggestions: ["Tambahkan Gemini API Key di tab Pengaturan agar Spooky bisa mendengarkan audio meeting."]
      };
    }

    const langNote = ConfigManager.getLanguage() === 'en'
      ? 'Write all JSON output values (except verbatim transcript which keeps original spoken language) in clear, natural English.'
      : 'Tulis seluruh nilai output JSON dalam bahasa Indonesia yang jelas dan alami.';
    const prompt = `${langNote}\nKamu adalah notulis rapat teknis yang sangat tajam, konkret, dan anti basa-basi.
Dengarkan rekaman audio berikut dengan teliti (bahasa Indonesia, Inggris, atau campuran), lalu buat notulensi dalam JSON murni (tanpa markdown).

ATURAN WAJIB:
- DILARANG memakai pembuka meta-narasi seperti "Rapat ini membahas...", "Pembicara menjelaskan...", "Diskusi ini bertujuan...".
- Langsung tulis fakta, keputusan, syarat, nama fitur, alur, angka, atau contoh kasus konkret yang benar-benar diucapkan.
- DILARANG menulis definisi umum atau teori generik yang tidak spesifik pada kasus di audio.
- Jika audio berisi demo aplikasi/review/bimbingan, SETIAP saran, kritik, atau permintaan revisi WAJIB dipecah menjadi 1 item terpisah di "actionItems" lengkap dengan nama fitur/halaman/komponen yang diminta direvisi (jangan digabung).
- Jika tidak ada action item yang disebut, kembalikan actionItems: [].

Hasilkan JSON dengan struktur persis berikut:
{
  "transcript": "Transkrip VERBATIM kata per kata sesuai ucapan asli di audio (pertahankan kalimat langsung pembicara; DILARANG merangkum atau memparafrase jadi narasi seperti 'Pembahasan mengenai...').",
  "summary": "Inti konkret hasil/keputusan dalam 2-3 kalimat langsung (tanpa 'Rapat ini membahas...').",
  "keyPoints": [
    "Fakta / keputusan / syarat / alur konkret 1",
    "Fakta / keputusan / syarat / alur konkret 2"
  ],
  "actionItems": [
    {
      "task": "Tugas spesifik yang benar-benar disebut",
      "assignee": "Nama PIC jika disebut, atau Umum",
      "deadline": "Deadline persis jika disebut, atau ''"
    }
  ],
  "aiSuggestions": [
    "Tindak lanjut spesifik yang relevan langsung dengan kasus di audio"
  ]
}`;

    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const body = {
          contents: [
            {
              role: "user",
              parts: [
                { text: prompt },
                {
                  inline_data: {
                    mime_type: mimeType.split(';')[0] || 'audio/webm',
                    data: audioBase64
                  }
                }
              ]
            }
          ],
          generationConfig: { responseMimeType: "application/json", temperature: 0.3, maxOutputTokens: 4096 }
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(25000)
        });

        if (res.ok) {
          const data = await res.json();
          const rawJson = AIEngine.extractText(data);
          if (rawJson) {
            const cleaned = rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
            return JSON.parse(cleaned);
          }
        }
      } catch (err) {
        console.warn(`[AIEngine] Audio MoM failed on ${model}:`, err.message);
      }
    }

    return {
      error: true,
      summary: "Gagal memproses audio ke Gemini API. Coba periksa koneksi internet atau API Key di Pengaturan.",
      transcript: "",
      keyPoints: [],
      actionItems: [],
      aiSuggestions: ["Kamu juga bisa menempelkan transkrip teks secara manual lalu klik Buat Notulensi."]
    };
  }

  // Klasifikasi cepat perintah Jarvis berbasis teks (buka app, buka web, rekam rapat, dll.)
  static detectQuickCommand(text) {
    const q = (text || '').trim();
    const low = q.toLowerCase();

    if (/(mulai|start|nyalakan|jalanin|buka).*(rekam|notulen|notulensi|rapat|meeting)/i.test(low)) {
      return { intent: 'start_meeting', target: '', reply: 'Siap! Aku mulai rekam notulensi rapat sekarang ya 🎙️👻' };
    }
    if (/(stop|berhenti|hentikan|selesai|matikan).*(rekam|notulen|notulensi|rapat|meeting)/i.test(low)) {
      return { intent: 'stop_meeting', target: '', reply: 'Oke, rekaman dihentikan! Aku susun notulensinya sekarang ✨' };
    }
    if (/(buka|lihat|tampilkan).*(jadwal|tugas|daftar tugas)/i.test(low)) {
      return { intent: 'open_tasks', target: '', reply: 'Siap, aku bukain daftar tugas dan jadwalmu ya 📜👻' };
    }

    const addMatch = q.match(/^(?:tolong\s+)?(?:tambah(?:in|kan)?|catat(?:in|kan)?|ingatkan|ingetin)\s+(?:tugas\s+|jadwal\s+)?(.+)/i);
    if (addMatch && addMatch[1]) {
      return { intent: 'add_task', target: addMatch[1].trim(), reply: `Oke, aku catat "${addMatch[1].trim()}" ke daftar tugasmu! ✨` };
    }

    const openMatch = q.match(/^(?:tolong\s+)?(?:buka(?:in|kan)?|jalanin|open)\s+(.+)/i);
    if (openMatch && openMatch[1]) {
      const target = openMatch[1].trim();
      const webMap = {
        youtube: 'https://www.youtube.com',
        google: 'https://www.google.com',
        gmail: 'https://mail.google.com',
        github: 'https://github.com',
        chatgpt: 'https://chatgpt.com',
        instagram: 'https://www.instagram.com',
        tiktok: 'https://www.tiktok.com',
        netflix: 'https://www.netflix.com',
        canva: 'https://www.canva.com',
        meet: 'https://meet.google.com',
        'google meet': 'https://meet.google.com',
        drive: 'https://drive.google.com'
      };
      const tLow = target.toLowerCase();
      for (const [k, url] of Object.entries(webMap)) {
        if (tLow === k || tLow.startsWith(k + ' ')) {
          return { intent: 'open_url', target: url, reply: `Siap, aku bukain ${k} sekarang ya 🚀👻` };
        }
      }
      if (/^https?:\/\/|\.(com|id|org|net|io|ai)\b/i.test(target)) {
        return { intent: 'open_url', target, reply: `Oke, aku buka ${target} sekarang! 🌐` };
      }
      return { intent: 'open_app', target, reply: `Siap, aku bukain ${target} sekarang ya 🚀👻` };
    }

    const searchMatch = q.match(/^(?:tolong\s+)?(?:cari(?:in|kan)?|search|googling)\s+(.+?)(?:\s+di\s+google)?$/i);
    if (searchMatch && searchMatch[1]) {
      return {
        intent: 'open_url',
        target: 'https://www.google.com/search?q=' + encodeURIComponent(searchMatch[1].trim()),
        reply: `Siap, aku cariin "${searchMatch[1].trim()}" di Google ya 🔍👻`
      };
    }

    return null;
  }

  // Dengarkan perintah suara Jarvis via Gemini Audio dan keluarkan intent + balasan
  static async processJarvisAudio(audioBase64, mimeType = 'audio/webm', taskSummary = '') {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();
    if (!apiKey || !audioBase64) {
      return { intent: 'chat', target: '', transcript: '', reply: 'Maaf, suara belum bisa diproses. Pastikan Gemini API Key terisi ya 👻' };
    }

    const prompt = `Kamu adalah Spooky, asisten suara desktop ala Jarvis yang ramah & santai.
Dengarkan perintah suara pengguna berikut, lalu pahami maksudnya dan keluarkan JSON murni (tanpa markdown):
${taskSummary ? `\nDATA JADWAL ASLI PENGGUNA:\n${taskSummary}\n(Jangan mengarang jadwal yang tidak ada di data ini!)` : ''}

Pilihan "intent":
- "open_app": membuka aplikasi Windows (target: nama app seperti "chrome", "vscode", "spotify", "notepad", "calculator", "discord", "zoom", "whatsapp", "explorer", "word", "excel")
- "open_url": membuka website atau mencari di Google (target: URL lengkap https://...)
- "start_meeting": mulai merekam notulensi rapat
- "stop_meeting": menghentikan rekaman rapat
- "open_tasks": membuka daftar tugas/jadwal
- "add_task": menambah tugas baru (target: kalimat tugas beserta waktunya, misal "Kumpul laporan besok jam 3 sore")
- "chat": jika hanya ngobrol santai atau bertanya biasa (target: "")

Format JSON wajib:
{
  "transcript": "apa yang diucapkan pengguna",
  "intent": "open_app" | "open_url" | "start_meeting" | "stop_meeting" | "open_tasks" | "add_task" | "chat",
  "target": "isi target sesuai intent",
  "reply": "balasan singkat, hangat, & natural dari Spooky (1-2 kalimat bahasa Indonesia)"
}`;

    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const body = {
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType.split(';')[0] || 'audio/webm', data: audioBase64 } }
              ]
            }
          ],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.25 }
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000)
        });
        if (res.ok) {
          const data = await res.json();
          const rawJson = AIEngine.extractText(data);
          if (rawJson) {
            const cleaned = rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
            return JSON.parse(cleaned);
          }
        }
      } catch (err) {
        console.warn(`[AIEngine] Jarvis audio failed on ${model}:`, err.message);
      }
    }

    return { intent: 'chat', target: '', transcript: '', reply: 'Maaf, tadi suaranya kurang jelas. Boleh ulangi lagi? 👻' };
  }

  static async synthesizeEdgeNeuralVoice(clean, isEn = false) {
    if (!MsEdgeTTS || !EDGE_OUTPUT_FORMAT || !clean) return null;
    try {
      const tts = new MsEdgeTTS();
      const voice = isEn ? 'en-US-AnaNeural' : 'id-ID-GadisNeural';
      await tts.setMetadata(voice, EDGE_OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(clean, { pitch: '+10%', rate: '+6%' });
      const chunks = [];
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Edge TTS timeout')), 12000);
        audioStream.on('data', (c) => chunks.push(c));
        audioStream.on('end', () => {
          clearTimeout(timer);
          resolve();
        });
        audioStream.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      const buf = Buffer.concat(chunks);
      if (!buf.length) return null;
      return { data: buf.toString('base64'), mimeType: 'audio/mpeg' };
    } catch (err) {
      console.warn('[AIEngine] Edge Neural TTS failed:', err.message);
      return null;
    }
  }

  static async synthesizeCuteVoice(text) {
    const keys = AIEngine.getGeminiKeys();
    const clean = String(text || '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/[*_`#]/g, '')
      .trim();
    if (!clean) return null;

    const en = ConfigManager.getLanguage() === 'en';
    const cacheKey = `${en ? 'en' : 'id'}:${clean}`;
    if (!AIEngine._ttsCache) AIEngine._ttsCache = new Map();
    if (AIEngine._ttsCache.has(cacheKey)) return AIEngine._ttsCache.get(cacheKey);

    const diskHit = AIEngine.readDiskTtsCache(cacheKey);
    if (diskHit) {
      AIEngine._ttsCache.set(cacheKey, diskHit);
      return diskHit;
    }

    if (!AIEngine._ttsKeyCooldowns) AIEngine._ttsKeyCooldowns = new Map();
    const now = Date.now();
    const ttsModels = ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts'];
    const prompt = en
      ? `Say the following sentence in a super cute, cheerful, soft animated little ghost voice. Say ONLY this sentence without adding anything:\n"${clean}"`
      : `Ucapkan kalimat berikut dengan suara yang sangat imut, ceria, lembut, dan menggemaskan seperti karakter hantu kecil animasi yang ramah. Ucapkan hanya kalimat ini saja tanpa tambahan apa pun:\n"${clean}"`;

    for (const apiKey of keys) {
      const coolUntil = AIEngine._ttsKeyCooldowns.get(apiKey) || 0;
      if (now < coolUntil) continue;

      let keyExhausted = false;
      for (const model of ttsModels) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
          const body = {
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.35,
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Leda' } }
              }
            }
          };
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(16000)
          });
          if (res.status === 429) {
            keyExhausted = true;
            continue;
          }
          if (res.ok) {
            const data = await res.json();
            const inline = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
            if (inline && inline.data) {
              const result = { data: inline.data, mimeType: inline.mimeType || 'audio/l16; rate=24000' };
              AIEngine._ttsCache.set(cacheKey, result);
              AIEngine.writeDiskTtsCache(cacheKey, result);
              return result;
            }
          }
        } catch (err) {
          console.warn(`[AIEngine] TTS failed on ${model}:`, err.message);
        }
      }
      if (keyExhausted) {
        AIEngine._ttsKeyCooldowns.set(apiKey, Date.now() + 10 * 60 * 1000);
      }
    }

    const edgeAudio = await AIEngine.synthesizeEdgeNeuralVoice(clean, en);
    if (edgeAudio) {
      AIEngine._ttsCache.set(cacheKey, edgeAudio);
      return edgeAudio;
    }
    return null;
  }

  static async analyzeClassSession({ audioBase64 = '', mimeType = 'audio/webm', transcript = '', slides = [] }) {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();

    if (!apiKey) {
      return {
        error: true,
        title: 'Catatan Kelas',
        summary: 'Gemini API Key belum diatur di Tab Pengaturan.',
        transcript: transcript || '',
        concepts: [],
        codeAndSlides: [],
        assignments: [],
        quiz: []
      };
    }

    if (!audioBase64 && !transcript.trim() && (!slides || !slides.length)) {
      return {
        error: true,
        title: 'Catatan Kelas',
        summary: 'Belum ada rekaman suara, slide yang ditangkap, atau teks materi.',
        transcript: '',
        concepts: [],
        codeAndSlides: [],
        assignments: [],
        quiz: []
      };
    }

    const langNote = ConfigManager.getLanguage() === 'en'
      ? 'Write all JSON output values (except verbatim transcript which keeps original spoken language) in clear, natural English.'
      : 'Tulis seluruh nilai output JSON dalam bahasa Indonesia yang jelas dan alami.';
    const hasSlides = Array.isArray(slides) && slides.length > 0;
    const prompt = `${langNote}\nKamu adalah notulis sesi kuliah/proyek yang super tajam, spesifik, dan praktis.
Analisis seluruh bahan berikut (audio, tangkapan layar slide/kode jika ada, dan/atau transkrip) lalu buat catatan terstruktur dalam JSON murni tanpa markdown.

ATURAN KERAS (WAJIB PATUHI):
1. DILARANG memakai gaya esai/pengamat seperti "Materi ini membahas tentang...", "Dosen menekankan bahwa...", "Sesi ini bertujuan...". Langsung tulis poin faktual, aturan, contoh kasus, atau arahan teknisnya.
2. DILARANG menulis definisi kamus/buku teks umum (contoh buruk: "Workflow: Urutan langkah-langkah..."). Semua isi "concepts" WAJIB berupa detail spesifik, syarat, pengecualian, alur nyata, atau contoh kasus yang benar-benar disebut di sesi ini (misal: platform apa, peran siapa, komponen apa yang wajib masuk).
3. Jangan memaksakan semuanya jadi "materi teori" — jika sesinya adalah arahan tugas/demo aplikasi/review proyek, catat persis ketentuannya, dan pecah SETIAP saran/revisi dosen menjadi 1 item terpisah di "assignments" lengkap dengan nama fitur/halaman yang harus direvisi (jangan digabung).
4. Field "codeAndSlides" HANYA diisi jika ada tangkapan layar slide/kode atau potongan kode eksplisit yang dibahas. Jika tidak ada slide/kode (${hasSlides ? 'ada slide terlampir' : 'TIDAK ada slide terlampir'}), kembalikan array kosong [].
5. Pertanyaan "quiz" WAJIB berbasis skenario/ketentuan spesifik yang dibahas di sesi ini, bukan pertanyaan teori umum.
${transcript ? `\nCatatan/Transkrip Teks:\n"""\n${transcript}\n"""` : ''}

Hasilkan JSON dengan struktur persis berikut:
{
  "title": "Judul topik spesifik sesuai inti pembahasan",
  "transcript": "Transkrip VERBATIM kata per kata sesuai ucapan asli di audio jika ada audio (DILARANG memparafrase/merangkum jadi narasi orang ketiga), atau kosongkan '' jika tidak ada audio",
  "summary": "2-3 kalimat langsung ke inti arahan/kesimpulan spesifik (tanpa 'Materi ini membahas...' atau 'Dosen menjelaskan...')",
  "concepts": [
    "Topik/Aturan Spesifik 1: detail konkret, syarat, alur, atau contoh nyata yang disebut di sesi ini",
    "Topik/Aturan Spesifik 2: detail konkret, pengecualian, atau komponen spesifik yang disebut"
  ],
  "codeAndSlides": [
    "Penjelasan spesifik kode/rumus/slide dari gambar layar (kosongkan [] jika tidak ada slide/kode)"
  ],
  "assignments": [
    {
      "task": "Tugas, presentasi, atau kewajiban spesifik yang disebut (kosongkan [] jika tidak ada)",
      "deadline": "Deadline persis jika disebut, atau ''"
    }
  ],
  "quiz": [
    {
      "question": "Pertanyaan cek pemahaman berbasis kasus/aturan spesifik dari sesi ini",
      "answer": "Jawaban singkat dan persis sesuai konteks sesi"
    }
  ]
}`;

    const parts = [{ text: prompt }];
    if (audioBase64) {
      parts.push({
        inline_data: {
          mime_type: mimeType.split(';')[0] || 'audio/webm',
          data: audioBase64
        }
      });
    }
    if (Array.isArray(slides) && slides.length) {
      slides.slice(-15).forEach((s) => {
        if (s && s.data) {
          parts.push({
            inline_data: {
              mime_type: 'image/jpeg',
              data: s.data
            }
          });
        }
      });
    }

    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const body = {
          contents: [{ role: 'user', parts }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.3, maxOutputTokens: 4096 }
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000)
        });
        if (res.ok) {
          const data = await res.json();
          const rawJson = AIEngine.extractText(data);
          if (rawJson) {
            const cleaned = rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
            return JSON.parse(cleaned);
          }
        }
      } catch (err) {
        console.warn(`[AIEngine] Class session failed on ${model}:`, err.message);
      }
    }

    return {
      error: true,
      title: 'Catatan Kelas',
      summary: 'Gagal memproses materi kelas ke Gemini API. Coba lagi sebentar ya.',
      transcript: transcript || '',
      concepts: [],
      codeAndSlides: [],
      assignments: [],
      quiz: []
    };
  }

  static async transcribeAudioChunk({ audioBase64 = '', mimeType = 'audio/webm', partNumber = 1, isClass = true }) {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();
    if (!apiKey || !audioBase64) {
      return { success: false, text: '' };
    }

    const prompt = isClass
      ? `Catat potongan audio Bagian ${partNumber} dari sesi kelas/diskusi teknis. ` +
        `Tulis langsung poin faktual, aturan spesifik, nama fitur/komponen, contoh kasus nyata, kode/rumus, dan tugas yang diucapkan (maksimal 250 kata, format bullet). ` +
        `DILARANG menulis definisi kamus umum atau pembuka seperti "Dosen membahas..." / "Materi ini menjelaskan...".`
      : `Catat potongan audio Bagian ${partNumber} dari rapat. ` +
        `Tulis langsung fakta spesifik, keputusan, syarat, angka, dan action item/PIC/deadline yang diucapkan (maksimal 250 kata, format bullet). ` +
        `DILARANG memakai pembuka seperti "Rapat membahas..." atau kalimat umum.`;

    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const body = {
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType.split(';')[0] || 'audio/webm', data: audioBase64 } }
              ]
            }
          ],
          generationConfig: { maxOutputTokens: 1536, temperature: 0.25 }
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000)
        });
        if (res.ok) {
          const data = await res.json();
          const text = AIEngine.extractText(data);
          if (text) return { success: true, text };
        }
      } catch (err) {
        console.warn(`[AIEngine] Chunk ${partNumber} failed on ${model}:`, err.message);
      }
    }
    return { success: false, text: '' };
  }

  static async explainScreenNow(screenshotBase64, contextText = '') {
    const config = ConfigManager.getConfig();
    const apiKey = AIEngine.getPrimaryGeminiKey();
    if (!apiKey || !screenshotBase64) {
      return 'Belum bisa membaca layar. Pastikan Gemini API Key sudah diisi di Pengaturan ya 👻';
    }

    const en = ConfigManager.getLanguage() === 'en';
    const prompt = (en
      ? 'You are Spooky, a smart study buddy who explains code/slides clearly in casual English. ' +
        'Look at this online class screenshot and explain the core concept shown in 3-4 short, clear sentences without filler.'
      : 'Kamu adalah Spooky, teman belajar yang jago menjelaskan materi kuliah/koding dengan bahasa Indonesia santai dan gampang dipahami. ' +
        'Lihat tangkapan layar kelas online ini (bisa berupa slide, kode, rumus, atau Colab). ' +
        'Jelaskan inti yang sedang dibahas di layar dalam 3-4 kalimat singkat yang langsung paham (tanpa basa-basi panjang).') +
      (contextText ? `\nContext:\n${contextText.slice(-500)}` : '');

    for (const model of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const body = {
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inline_data: { mime_type: 'image/jpeg', data: screenshotBase64 } }
              ]
            }
          ],
          generationConfig: { maxOutputTokens: 1024, temperature: 0.5 }
        };
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000)
        });
        if (res.ok) {
          const data = await res.json();
          const text = AIEngine.extractText(data);
          if (text) return text;
        }
      } catch (err) {
        console.warn(`[AIEngine] Explain screen failed on ${model}:`, err.message);
      }
    }
    return 'Maaf, gagal membaca layar saat ini. Coba klik lagi sebentar ya 👻';
  }

  static async commentOnSong(artist, title) {
    const config = ConfigManager.getConfig();
    const provider = config.aiProvider || 'gemini';
    const en = ConfigManager.getLanguage() === 'en';
    const systemPrompt = en
      ? 'You are Spooky, a chill tiny ghost hanging out on the user\'s desktop. ' +
        'The user is listening to a song on Spotify. Write 1-2 short, spontaneous, friendly sentences in English reacting to the song\'s vibe, mood, or meaning. ' +
        'NEVER use stiff clichés like "Great song choice!". Max 22 words, 1-2 emojis (🎧👻✨).'
      : 'Kamu adalah Spooky, hantu kecil santai dan akrab yang nongkrong di pojok layar laptop pengguna. ' +
        'Pengguna sedang memutar lagu di Spotify. Berikan 1-2 kalimat celetukan spontan bahasa Indonesia yang natural, hangat, dan nyambung dengan vibes/mood/makna lagu tersebut (misal galau, chill, semangat, nostalgia, atau larut malam). ' +
        'DILARANG pakai kalimat kaku/klise seperti "Wah lagu yang bagus!" atau "Pilihan musik yang keren!". Maksimal 22 kata, pakai 1-2 emoji saja (🎧👻✨).';
    const userMsg = `Lagu yang sedang diputar di Spotify: "${title}" oleh ${artist}.`;
    const turns = [{ role: 'user', text: userMsg }];

    if (provider === 'groq' && config.groqApiKey && config.groqApiKey.trim()) {
      try {
        const res = await AIEngine.callOpenAICompatible(
          'https://api.groq.com/openai/v1/chat/completions',
          config.groqApiKey.trim(),
          config.groqModel || 'llama-3.3-70b-versatile',
          systemPrompt,
          turns
        );
        if (res) return res;
      } catch {}
    }

    if (provider === 'openrouter' && config.openrouterApiKey && config.openrouterApiKey.trim()) {
      try {
        const res = await AIEngine.callOpenAICompatible(
          'https://openrouter.ai/api/v1/chat/completions',
          config.openrouterApiKey.trim(),
          config.openrouterModel || 'meta-llama/llama-3.3-70b-instruct:free',
          systemPrompt,
          turns,
          { 'HTTP-Referer': 'https://spooky-assistant.local', 'X-Title': 'Spooky Assistant' }
        );
        if (res) return res;
      } catch {}
    }

    const apiKey = AIEngine.getPrimaryGeminiKey();
    if (apiKey) {
      const res = await AIEngine.callGeminiText(apiKey, systemPrompt, turns);
      if (res) return res;
    }

    return null;
  }

  static localSmartResponse(query) {
    const q = query.toLowerCase();
    if (q.includes('jadwal') || q.includes('tugas')) {
      return "Kamu bisa cek tab 'Jadwal & Tugas' di dashboard untuk melihat deadline hari ini dan minggu depan ya! 👻📋";
    }
    if (q.includes('rapat') || q.includes('meeting') || q.includes('notulen')) {
      return "Klik tab 'Meeting Notetaker' lalu nyalakan mikrofon, nanti aku catatkan semua poin penting dan tugasnya! 🎙️✨";
    }
    return "Aku di sini siap menemanimu mengatur jadwal dan mencatat notulensi meeting! Ada yang bisa kubantu? 👻🤍";
  }
}

module.exports = AIEngine;
