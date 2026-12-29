const express = require('express');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const postgresPkg = require('postgres');
const postgres = postgresPkg.default || postgresPkg;
const { usePostgresAuthState } = require('./postgresAuthState');

const app = express();
app.use(express.json());

// Enable CORS
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, apikey, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.API_KEY || 'energym2026';
const SESSION_KEY = process.env.INSTANCE_NAME || 'energym';
const RAW_DB_URL = (
  process.env.AVALIE_DATABASE_URL ||
  process.env.DIRECT_URL ||
  process.env.DATABASE_URL ||
  ''
).trim();
const DB_URL = RAW_DB_URL
  .replace(':6543/', ':5432/')
  .replace(/\?pgbouncer=true&/i, '?')
  .replace(/[?&]pgbouncer=true$/i, '');

const AUTH_DIR = path.join(__dirname, 'auth_session');

let dbSql = null;
function getSql() {
  if (!dbSql && DB_URL) {
    dbSql = postgres(DB_URL, {
      ssl: 'require',
      prepare: false,
      max: 3,
      idle_timeout: 20,
      connect_timeout: 10,
      no_subscribe: true,
      onnotice: () => {}
    });
  }
  return dbSql;
}

let sock = null;
let qrRaw = null;
let qrBase64 = null;
let connectionState = 'connecting';
let connectionInfo = null;

async function startWhatsApp() {
  const sql = getSql();
  let auth;
  if (sql) {
    console.log('🔐 Usando Postgres para persistir sessão do WhatsApp.');
    auth = await usePostgresAuthState(sql, SESSION_KEY);
  } else {
    console.log('📁 DATABASE_URL não definida; usando pasta local auth_session.');
    if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
    const fileAuth = await useMultiFileAuthState(AUTH_DIR);
    auth = {
      state: fileAuth.state,
      saveCreds: fileAuth.saveCreds,
      clearAuth: async () => {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      }
    };
  }

  const { state, saveCreds, clearAuth } = auth;
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: true,
    auth: state,
    browser: ['ENERGYM Oficial', 'Chrome', '124.0.0.0'],
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrRaw = qr;
      qrBase64 = await QRCode.toDataURL(qr);
      connectionState = 'connecting';
      console.log('⚡ Novo QR Code gerado! Abra /qr para escanear.');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      connectionState = 'close';
      qrRaw = null;
      qrBase64 = null;
      console.log('Conexão fechada. Reconectando...', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 3000);
      } else {
        console.log('Dispositivo desconectado (loggedOut). Limpando sessão...');
        try { await clearAuth(); } catch (e) {}
        setTimeout(startWhatsApp, 3000);
      }
    } else if (connection === 'open') {
      connectionState = 'open';
      qrRaw = null;
      qrBase64 = null;
      connectionInfo = sock.user;
      console.log('✅ WHATSAPP DA ACADEMIA CONECTADO COM SUCESSO!', sock.user);
    }
  });
}

startWhatsApp().catch((err) => {
  console.error('Erro ao iniciar WhatsApp:', err);
  setTimeout(startWhatsApp, 5000);
});

// API Endpoints compatible with Evolution API format
app.get('/', (req, res) => {
  res.json({
    status: 200,
    message: 'ENERGYM Native WhatsApp Engine Online (Sem Docker)',
    state: connectionState,
    user: connectionInfo
  });
});

app.get('/instance/connectionState/:instance', (req, res) => {
  res.json({
    instance: {
      instanceName: req.params.instance,
      state: connectionState
    }
  });
});

app.get('/instance/connect/:instance', (req, res) => {
  if (connectionState === 'open') {
    return res.json({ instance: { state: 'open' }, state: 'open' });
  }
  res.json({
    count: 1,
    code: qrRaw,
    base64: qrBase64,
    pairingCode: null
  });
});

app.post(['/message/sendText', '/message/sendText/:instance'], async (req, res) => {
  try {
    const reqKey = req.headers['apikey'] || req.headers['x-api-key'];
    if (API_KEY && reqKey !== API_KEY) {
      return res.status(401).json({ success: false, error: 'Unauthorized: apikey inválida.' });
    }
    if (connectionState !== 'open' || !sock) {
      return res.status(400).json({
        success: false,
        error: 'WhatsApp da academia não está conectado. Escaneie o QR Code em http://localhost:' + PORT + '/qr'
      });
    }

    const { number, phone, text, message } = req.body || {};
    const rawTarget = number || phone;
    const messageText = text || message;

    if (!rawTarget) return res.status(400).json({ success: false, error: 'Número de telefone obrigatório.' });
    if (!messageText) return res.status(400).json({ success: false, error: 'Texto da mensagem obrigatório.' });

    let clean = String(rawTarget).replace(/\D/g, '');
    if (!clean.startsWith('55')) clean = `55${clean}`;
    const jid = `${clean}@s.whatsapp.net`;

    const sent = await sock.sendMessage(jid, { text: messageText });
    console.log(`[DISPARO OK] Para: ${clean} | Msg: ${messageText.slice(0, 40)}...`);

    return res.json({
      success: true,
      status: 'SUCCESS',
      messageId: sent?.key?.id,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('Erro no envio de mensagem:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Falha ao enviar mensagem via WhatsApp'
    });
  }
});

// Beautiful UI QR Code Screen
app.get('/qr', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>WhatsApp ENERGYM • Conectar</title>
  <style>
    body {
      background: #090a0f;
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
    }
    .card {
      background: #11141c;
      border: 1px solid #1f2533;
      border-radius: 24px;
      padding: 36px 32px;
      text-align: center;
      max-width: 420px;
      width: 100%;
      box-shadow: 0 20px 50px rgba(0, 255, 65, 0.08);
    }
    h1 { color: #00ff41; font-size: 20px; font-weight: 900; margin: 0 0 8px 0; text-transform: uppercase; }
    p { color: #9ba1b0; font-size: 13px; line-height: 1.5; margin: 0 0 20px 0; }
    .qr-container {
      background: #ffffff;
      padding: 16px;
      border-radius: 20px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 250px;
      min-height: 250px;
      margin-bottom: 20px;
    }
    img#qrImg { width: 240px; height: 240px; display: block; border-radius: 8px; }
    .connected-box {
      display: none;
      background: rgba(0, 255, 65, 0.15);
      border: 1px solid #00ff41;
      border-radius: 16px;
      padding: 24px;
      color: #00ff41;
      font-size: 16px;
      font-weight: bold;
    }
  </style>
</head>
<body>
  <div class="card">
    <div style="display:inline-block; background:rgba(0,255,65,0.15); border:1px solid rgba(0,255,65,0.3); color:#00ff41; font-size:11px; font-weight:bold; padding:4px 12px; border-radius:20px; margin-bottom:16px;">
      MOTOR NATIVO LEVE (SEM DOCKER)
    </div>
    <h1>Conectar WhatsApp ENERGYM</h1>
    <p>Abra o WhatsApp &rarr; <strong>Aparelhos Conectados</strong> &rarr; <strong>Conectar um aparelho</strong>:</p>

    <div id="qrWrapper" class="qr-container">
      <img id="qrImg" src="" alt="Carregando QR Code..." />
    </div>

    <div id="connectedBox" class="connected-box">
      🎉 WhatsApp da Academia CONECTADO!
      <div style="font-size:12px; color:#a7f3d0; margin-top:8px; font-weight:normal;">O motor já está pronto para disparar todas as mensagens da academia.</div>
    </div>

    <div id="statusInfo" style="font-size:12px; color:#64748b;">Aguardando leitura do QR Code...</div>
  </div>

  <script>
    async function update() {
      try {
        const res = await fetch('/instance/connect/energym');
        const data = await res.json();
        if (data.state === 'open') {
          document.getElementById('qrWrapper').style.display = 'none';
          document.getElementById('connectedBox').style.display = 'block';
          document.getElementById('statusInfo').innerText = '✅ Status: Conectado e Ativo!';
          return;
        }
        if (data.base64) {
          document.getElementById('qrImg').src = data.base64;
          document.getElementById('statusInfo').innerText = 'QR Code gerado na hora! Aponte a câmera.';
        }
      } catch (e) {}
    }
    update();
    setInterval(update, 3000);
  </script>
</body>
</html>
  `);
});

app.listen(PORT, () => {
  console.log(`==========================================================`);
  console.log(`  MOTOR DE WHATSAPP ENERGYM INICIADO NA PORTA ${PORT}`);
  console.log(`  Acesse para conectar: http://localhost:${PORT}/qr`);
  console.log(`==========================================================`);
});

