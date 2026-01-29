import { GoogleGenAI, Modality } from "https://esm.sh/@google/genai";

// --- Service Worker & PWA ---
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(err => console.error('SW Error', err));
    });
}

let deferredPrompt;
const installModal = document.getElementById('installModal');
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    setTimeout(() => { if(installModal) installModal.style.display = 'flex'; }, 3000);
});

document.getElementById('btnInstallConfirm')?.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    installModal.style.display = 'none';
    deferredPrompt.prompt();
    deferredPrompt = null;
});

document.getElementById('btnInstallClose')?.addEventListener('click', () => {
    installModal.style.display = 'none';
});

// --- Configurações Iniciais ---
pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

const el = {
    log: document.getElementById("log"),
    statusText: document.getElementById("statusText"),
    statusDot: document.getElementById("statusDot"),
    text: document.getElementById("text"),
    apiKey: document.getElementById("apiKey"),
    voice: document.getElementById("voice"),
    btnConnect: document.getElementById("btnConnect"),
    btnMic: document.getElementById("btnMic"),
    micBar: document.getElementById("micBar"),
    vol: document.getElementById("vol"),
    pdfFile: document.getElementById("pdfFile"),
    btnRead: document.getElementById("btnRead"),
    btnStop: document.getElementById("btnStop"),
    pageIndicator: document.getElementById("pageIndicator"),
    announcer: document.getElementById("announcer")
};

let session = null, micOn = false, reading = false, pagesData = [], readingQueue = [], activeSources = [], nextPlayTime = 0, turnDoneResolver = null;
const WAKE_WORD = "voz", OUT_SR = 24000;

// --- Motor de Áudio HD ---
const outCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: OUT_SR });
const gainNode = outCtx.createGain();
const compressor = outCtx.createDynamicsCompressor();
compressor.threshold.setValueAtTime(-14, outCtx.currentTime);
compressor.knee.setValueAtTime(35, outCtx.currentTime);
compressor.ratio.setValueAtTime(4, outCtx.currentTime);
compressor.attack.setValueAtTime(0.005, outCtx.currentTime);
compressor.release.setValueAtTime(0.2, outCtx.currentTime);
gainNode.connect(compressor);
compressor.connect(outCtx.destination);

function announce(msg) {
    if(el.announcer) el.announcer.textContent = msg;
    const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if(el.log) {
        el.log.innerHTML += `<div><span class="text-slate-600">[${t}]</span> ${msg}</div>`;
        el.log.scrollTop = el.log.scrollHeight;
    }
}

function playAudioHD(b64) {
    const bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const len = (bytes.length / 2) | 0, f32 = new Float32Array(len), view = new DataView(bytes.buffer);
    for (let i = 0; i < len; i++) f32[i] = view.getInt16(i * 2, true) / 32768.0;

    const buffer = outCtx.createBuffer(1, f32.length, OUT_SR), src = outCtx.createBufferSource();
    buffer.getChannelData(0).set(f32);
    src.buffer = buffer; src.connect(gainNode);

    const now = outCtx.currentTime;
    if (nextPlayTime < now) nextPlayTime = now + 0.3; // Jitter Buffer
    src.start(nextPlayTime);
    nextPlayTime += buffer.duration;
    activeSources.push(src);
    src.onended = () => { activeSources = activeSources.filter(s => s !== src); };
}

// --- Inteligência Artificial ---
async function connectIA() {
    const key = el.apiKey.value.trim();
    if (!key) return announce("❌ API Key ausente.");
    
    el.statusText.textContent = "CONECTANDO...";
    el.statusDot.className = "w-4 h-4 rounded-full bg-amber-400";

    try {
        const ai = new GoogleGenAI({ apiKey: key });
        const systemInstruction = `Você é o VozDoc Pro v23. Leia INTEGRALMENTE sem resumir. Ignore links e ruído de PDF. Resuma apenas se o usuário pedir "voz, resuma". Use entonação humana.`;
        
        session = await ai.live.connect({
            model: "gemini-2.5-flash-native-audio-preview-12-2025",
            config: { 
                systemInstruction, 
                responseModalities: [Modality.AUDIO], 
                speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: el.voice.value } } } 
            },
            callbacks: {
                onopen: () => { 
                    el.statusText.textContent = "MENTOR ONLINE"; 
                    el.statusDot.className = "w-4 h-4 rounded-full bg-emerald-500 shadow-lg";
                    announce("✅ Mentor Conectado.");
                },
                onmessage: async (m) => {
                    const userMsg = m?.serverContent?.inputTranscription?.text?.toLowerCase();
                    if (userMsg?.includes(WAKE_WORD)) {
                        if (userMsg.includes("pare")) stopReading();
                        if (userMsg.includes("resuma")) { reading = false; stopAudio(); }
                    }
                    const audio = m?.serverContent?.modelTurn?.parts?.find(p => p.inlineData)?.inlineData?.data;
                    if (audio) { 
                        if (outCtx.state !== "running") await outCtx.resume();
                        playAudioHD(audio); 
                    }
                    if (m?.serverContent?.turnComplete && turnDoneResolver) turnDoneResolver();
                },
                onerror: (e) => announce("❌ Erro: " + e.message)
            }
        });
    } catch (e) { announce("❌ Falha crítica: " + e.message); }
}

// --- PDF & Fila ---
async function indexPdf(file) {
    announce(`📄 Indexando: ${file.name}`);
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    let indexed = [], fullText = "";
    for (let i = 1; i <= pdf.numPages; i++) {
        const p = await pdf.getPage(i), c = await p.getTextContent();
        let t = c.items.map(x => x.str).join(" ").replace(/(https?:\/\/[^\s]+|www\.[^\s]+)/g, '').trim();
        indexed.push({ page: i, text: t });
        fullText += `[PÁGINA ${i}]\n${t}\n\n`;
    }
    pagesData = indexed;
    el.text.value = fullText;
    el.pageIndicator.textContent = `${pdf.numPages} PÁGS INDEXADAS`;
    announce("📚 Pronto para leitura.");
}

function stopAudio() {
    nextPlayTime = 0;
    activeSources.forEach(s => { try { s.stop(); } catch(e){} });
    activeSources = [];
}

function stopReading() {
    reading = false;
    readingQueue = [];
    stopAudio();
}

async function runReading() {
    while (readingQueue.length > 0 && reading) {
        const p = new Promise(res => turnDoneResolver = res);
        const chunk = readingQueue.shift();
        el.pageIndicator.textContent = `LENDO PÁGINA ${chunk.page}`;
        session.sendClientContent({ turns: [{ role: "user", parts: [{ text: `LEIA: ${chunk.text}` }] }], turnComplete: true });
        await p;
    }
    reading = false;
}

// --- UI Events ---
el.btnConnect.onclick = connectIA;
el.pdfFile.onchange = (e) => { if (e.target.files[0]) indexPdf(e.target.files[0]); };
el.btnRead.onclick = () => { if (!session || !pagesData.length) return; readingQueue = [...pagesData]; reading = true; runReading(); };
el.btnStop.onclick = stopReading;
el.vol.oninput = () => { gainNode.gain.value = el.vol.value; };
document.getElementById("btnCopy").onclick = () => { el.text.select(); document.execCommand('copy'); announce("📋 Copiado."); };

el.btnMic.onclick = async () => {
    if (!session) return announce("⚠️ Conecte primeiro.");
    if (!micOn) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const micCtx = new AudioContext(), source = micCtx.createMediaStreamSource(stream), proc = micCtx.createScriptProcessor(1024, 1, 1);
        proc.onaudioprocess = (e) => {
            const input = e.inputBuffer.getChannelData(0);
            let sum = 0; for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
            el.micBar.style.width = Math.min(100, Math.sqrt(sum / input.length) * 400) + "%";
            const pcm16 = new Int16Array(input.length);
            for (let i = 0; i < input.length; i++) pcm16[i] = Math.max(-1, Math.min(1, input[i])) * 32767;
            if (session) session.sendRealtimeInput({ audio: { data: btoa(String.fromCharCode.apply(null, new Uint8Array(pcm16.buffer))), mimeType: "audio/pcm;rate=16000" } });
        };
        source.connect(proc); proc.connect(micCtx.destination);
        micOn = true; el.btnMic.classList.add("mic-active");
    } else location.reload();
};

window.lucide.createIcons();
["click", "touchstart"].forEach(ev => window.addEventListener(ev, () => outCtx.resume(), {passive:true}));

