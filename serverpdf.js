const express    = require('express');
const session    = require('express-session');
const bodyParser = require('body-parser');
const path       = require('path');
const bcrypt     = require('bcryptjs');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode     = require('qrcode');
const { v4: uuidv4 } = require('uuid');
const fs         = require('fs');
const Busboy     = require('busboy');
const os         = require('os');
require('dotenv').config();

// ─── APP SETUP ────────────────────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3000;

const DATA_FILE    = path.join(__dirname, 'data',      'users.json');
const UPLOADS_DIR  = path.join(__dirname, 'uploads');
const PDF_DIR      = path.join(__dirname, 'pdf-files');

[path.join(__dirname,'data'), UPLOADS_DIR, PDF_DIR].forEach(d => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// Auto-detect server IP for PDF download links
function getLocalIP() {
    for (const nets of Object.values(os.networkInterfaces())) {
        for (const net of nets) {
            if (net.family === 'IPv4' && !net.internal) return net.address;
        }
    }
    return '127.0.0.1';
}
const LOCAL_URL = process.env.BASE_URL || `http://${process.env.SERVER_IP || getLocalIP()}:${PORT}`;
function getBaseUrl() { return global.NGROK_URL || LOCAL_URL; }
console.log(`[INFO] Local PDF URL: ${LOCAL_URL}`);

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use('/files', express.static(PDF_DIR));   // serve PDFs publicly

// Clean download endpoint — forces browser/WhatsApp to download the PDF
app.get('/download/:filename', (req, res) => {
    const filename = path.basename(req.params.filename); // prevent path traversal
    const filePath = path.join(PDF_DIR, filename);
    if (!fs.existsSync(filePath)) return res.status(404).send('File not found');
    // Use original-looking name: "Invoice.pdf" instead of "1234567_abcd.pdf"
    const displayName = req.query.name ? req.query.name + '.pdf' : 'Invoice.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${displayName}"`);
    res.sendFile(filePath);
});
app.use(session({
    secret: process.env.SESSION_SECRET || 'wacloud-secret-2024',
    resave: false, saveUninitialized: false,
    cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 }
}));

// ─── USER STORE ───────────────────────────────────────────────────────────────
function generatePin() {
    return Array.from({length:8}, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random()*36)]).join('');
}
function generateLicenseNo(users) {
    return 'WA-' + String(Object.keys(users).length + 1).padStart(4, '0');
}
function loadUsers() {
    if (fs.existsSync(DATA_FILE)) {
        try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch(e) {}
    }
    const u = {
        superadmin: {
            username: 'superadmin',
            password: bcrypt.hashSync(process.env.SUPER_ADMIN_PASS || 'admin@123', 10),
            role: 'superadmin', companyName: 'WA Cloud Admin',
            email: 'admin@wacloud.com', mobile: '',
            licenseNo: 'WA-0001', apiPin: generatePin(),
            apiKey: 'wacloud_superadmin_' + uuidv4().replace(/-/g,'').substr(0,16),
            credits: 999999, active: true,
            createdAt: new Date().toISOString(), messages: []
        }
    };
    saveUsers(u); return u;
}
function saveUsers(users) {
    const out = {};
    for (const [k,v] of Object.entries(users)) {
        out[k] = {...v};
        delete out[k].waClient; delete out[k].qrCode;
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(out, null, 2));
}
let users = loadUsers();

// ─── WHATSAPP CLIENTS ─────────────────────────────────────────────────────────
const waClients = new Map();
const waStatus  = new Map();

// ─── AUTH HELPERS ─────────────────────────────────────────────────────────────
function requireLogin(req, res, next) {
    if (req.session.user && users[req.session.user]) return next();
    res.status(401).json({ error: 'Not authenticated' });
}
function requireAdmin(req, res, next) {
    const u = users[req.session.user];
    if (u && (u.role === 'superadmin' || u.role === 'admin')) return next();
    res.status(403).json({ error: 'Admin access required' });
}
function getUserByApiKey(k) {
    for (const [un, u] of Object.entries(users)) if (u.apiKey === k) return { username: un, user: u };
    return null;
}
function getUserByPinLicense(lic, pin) {
    for (const [un, u] of Object.entries(users)) if (u.licenseNo === lic && u.apiPin === pin) return { username: un, user: u };
    return null;
}

// ─── PAGES ────────────────────────────────────────────────────────────────────
app.get('/',          (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/admin',     (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// ─── AUTH ROUTES ──────────────────────────────────────────────────────────────
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    const u = users[username];
    if (!u) return res.status(401).json({ error: 'Invalid credentials' });
    if (!u.active) return res.status(403).json({ error: 'Account inactive' });
    if (!await bcrypt.compare(password, u.password)) return res.status(401).json({ error: 'Invalid credentials' });
    req.session.user = username;
    res.json({ success: true, role: u.role });
});
app.post('/api/logout', (req, res) => { req.session.destroy(); res.json({ success: true }); });
app.get('/api/me', requireLogin, (req, res) => {
    const u  = users[req.session.user];
    const st = waStatus.get(req.session.user) || {};
    res.json({ username:u.username, companyName:u.companyName, email:u.email, mobile:u.mobile,
        licenseNo:u.licenseNo, apiPin:u.apiPin, apiKey:u.apiKey, credits:u.credits,
        role:u.role, active:u.active, createdAt:u.createdAt,
        waConnected:st.connected||false, waPhone:st.phone||null,
        messageCount:(u.messages||[]).length });
});

// ─── ADMIN ROUTES ─────────────────────────────────────────────────────────────
app.get('/api/admin/stats', requireLogin, requireAdmin, (req, res) => {
    res.json({
        totalUsers:    Object.keys(users).length,
        activeUsers:   Object.values(users).filter(u=>u.active).length,
        connectedWA:   waClients.size,
        totalMessages: Object.values(users).reduce((s,u)=>s+(u.messages||[]).length,0),
        totalCredits:  Object.values(users).reduce((s,u)=>s+(u.credits||0),0)
    });
});
app.get('/api/admin/users', requireLogin, requireAdmin, (req, res) => {
    res.json(Object.values(users).map(u => ({
        username:u.username, companyName:u.companyName, email:u.email, mobile:u.mobile,
        licenseNo:u.licenseNo, apiPin:u.apiPin, apiKey:u.apiKey, credits:u.credits,
        role:u.role, active:u.active, createdAt:u.createdAt,
        waConnected:(waStatus.get(u.username)||{}).connected||false,
        messageCount:(u.messages||[]).length
    })));
});
app.post('/api/admin/users', requireLogin, requireAdmin, async (req, res) => {
    const { username, password, companyName, email, mobile, credits, role } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
    if (users[username]) return res.status(400).json({ error: 'Username already exists' });
    users[username] = {
        username, password: await bcrypt.hash(password, 10),
        role: role||'user', companyName: companyName||username,
        email: email||'', mobile: mobile||'',
        licenseNo: generateLicenseNo(users), apiPin: generatePin(),
        apiKey: 'wacloud_'+username+'_'+uuidv4().replace(/-/g,'').substr(0,12),
        credits: parseInt(credits)||1000, active: true,
        createdAt: new Date().toISOString(), messages: []
    };
    saveUsers(users);
    const u = {...users[username]}; delete u.password;
    res.json({ success: true, user: u });
});
app.put('/api/admin/users/:username', requireLogin, requireAdmin, async (req, res) => {
    const { username } = req.params;
    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    const { companyName, email, mobile, credits, active, role, password } = req.body;
    if (companyName !== undefined) users[username].companyName = companyName;
    if (email      !== undefined) users[username].email        = email;
    if (mobile     !== undefined) users[username].mobile       = mobile;
    if (credits    !== undefined) users[username].credits      = parseInt(credits);
    if (active     !== undefined) users[username].active       = active;
    if (role !== undefined && username !== 'superadmin') users[username].role = role;
    if (password) users[username].password = await bcrypt.hash(password, 10);
    saveUsers(users);
    res.json({ success: true });
});
app.delete('/api/admin/users/:username', requireLogin, requireAdmin, (req, res) => {
    const { username } = req.params;
    if (username === 'superadmin') return res.status(403).json({ error: 'Cannot delete superadmin' });
    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    if (waClients.has(username)) { waClients.get(username).destroy().catch(()=>{}); waClients.delete(username); waStatus.delete(username); }
    delete users[username]; saveUsers(users);
    res.json({ success: true });
});
app.post('/api/admin/users/:username/credits', requireLogin, requireAdmin, (req, res) => {
    const { username } = req.params;
    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    const { amount, action } = req.body;
    users[username].credits = action === 'set' ? parseInt(amount) : users[username].credits + parseInt(amount);
    saveUsers(users);
    res.json({ success: true, credits: users[username].credits });
});

// ─── WHATSAPP ROUTES ──────────────────────────────────────────────────────────
app.post('/api/whatsapp/init', requireLogin, async (req, res) => {
    const username = req.session.user;
    if (!users[username].active) return res.status(403).json({ error: 'Account inactive' });
    try {
        if (waClients.has(username)) {
            const st = waStatus.get(username) || {};
            if (st.connected) return res.json({ success: true, connected: true });
        }
        const client = new Client({
            authStrategy: new LocalAuth({ clientId: username }),
            puppeteer: { headless: true, args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'] }
        });
        waStatus.set(username, { connected: false, qrCode: null, phone: null });
        client.on('qr',           async qr  => { waStatus.set(username, { connected: false, qrCode: await qrcode.toDataURL(qr), phone: null }); });
        client.on('ready',        ()         => { waStatus.set(username, { connected: true, qrCode: null, phone: client.info?.wid?.user||'Unknown' }); console.log(`[WA] ${username} ready`); });
        client.on('authenticated',()         => console.log(`[WA] ${username} authenticated`));
        client.on('disconnected', r          => { waStatus.set(username,{connected:false,qrCode:null,phone:null}); waClients.delete(username); console.log(`[WA] ${username} disconnected: ${r}`); });
        waClients.set(username, client);
        await client.initialize();
        res.json({ success: true, message: 'WhatsApp initializing...' });
    } catch (err) { res.status(500).json({ error: 'Failed to initialize', details: err.message }); }
});
app.get('/api/whatsapp/qr', requireLogin, (req, res) => {
    const st = waStatus.get(req.session.user) || {};
    res.json({ connected: st.connected||false, qrCode: st.qrCode||null, phone: st.phone||null });
});
app.post('/api/whatsapp/disconnect', requireLogin, async (req, res) => {
    const username = req.session.user;
    if (waClients.has(username)) { await waClients.get(username).destroy().catch(()=>{}); waClients.delete(username); waStatus.set(username,{connected:false,qrCode:null,phone:null}); }
    res.json({ success: true });
});

// ─── LOG ROUTES ───────────────────────────────────────────────────────────────
app.get('/api/messages', requireLogin, (req, res) => {
    res.json((users[req.session.user].messages||[]).slice(0,100));
});
app.get('/api/admin/messages', requireLogin, requireAdmin, (req, res) => {
    const all = [];
    for (const [un, u] of Object.entries(users))
        (u.messages||[]).forEach(m => all.push({...m, username:un, company:u.companyName}));
    all.sort((a,b) => new Date(b.sentAt)-new Date(a.sentAt));
    res.json(all.slice(0,200));
});

// ═════════════════════════════════════════════════════════════════════════════
//  BUSY SOFTWARE INTEGRATION
//  BUSY sends TWO requests per invoice:
//
//  1. POST /api/SendMsg  multipart  ~120KB
//       MobileNo = "{mobile}"  ← literal placeholder (not real number!)
//       [body contains the actual PDF file with no field name]
//
//  2. GET /api/SendMsg  × 15-20 times  (rapid succession)
//       MobileNo = "918112272291"  ← real number
//       Msg      = "{chunk of invoice text}"
//
//  Strategy:
//    Step 1 → save PDF to disk, queue it under key = licenseNo + "_pdf"
//    Step 2 → buffer text chunks under key = licenseNo + "_" + mobile
//             on first chunk, grab queued PDF and attach it
//             after 700ms silence → combine all chunks → send ONE WhatsApp message
// ═════════════════════════════════════════════════════════════════════════════

const pendingPDFs   = new Map();   // licenseNo → { filePath, ts }
const chunkBuffers  = new Map();   // licenseNo_mobile → { chunks[], pdfPath, timer, ... }

// ── Step 1: Flush combined message to WhatsApp ────────────────────────────────
async function flushChunks(key) {
    const buf = chunkBuffers.get(key);
    if (!buf) return;
    chunkBuffers.delete(key);

    // Strip BUSY's curly-brace wrappers from each chunk and join
    const combined = buf.chunks
        .map(c => c.replace(/^\{/, '').replace(/\}$/, ''))
        .join('')
        .replace(/\r\n/g, '\n')
        .trim();

    if (!combined && !buf.pdfPath) return;

    const f = getUserByPinLicense(buf.licenseNo, buf.apiPin) ||
              (buf.apiKey ? getUserByApiKey(buf.apiKey) : null);
    if (!f) { console.error('[FLUSH] Cannot resolve user for key:', key); return; }

    const { username, user } = f;

    if (!user.active)      { console.warn('[FLUSH] Account inactive:', username); return; }
    if (user.credits <= 0) { console.warn('[FLUSH] No credits:', username); return; }

    const st = waStatus.get(username) || {};
    if (!st.connected) { console.warn('[FLUSH] WA not connected:', username); return; }

    const client = waClients.get(username);
    if (!client) return;

    try {
        const num = buf.mobile.replace(/[^0-9]/g,'') + '@c.us';

        // Build PDF link if file exists
        let pdfLink = null;
        if (buf.pdfPath && fs.existsSync(buf.pdfPath)) {
            const ext      = path.extname(buf.pdfPath) || '.pdf';
            const fileName = Date.now() + '_' + uuidv4().replace(/-/g,'').substr(0,8) + ext;
            const dest     = path.join(PDF_DIR, fileName);
            fs.copyFileSync(buf.pdfPath, dest);
            pdfLink = `${getBaseUrl()}/download/${fileName}?name=Invoice`;
            // Clean up temp upload
            try { fs.unlinkSync(buf.pdfPath); } catch(e) {}
            console.log(`[PDF] Hosted: ${pdfLink}`);
        }

        // Compose final message
        let msg = combined || '';
        if (pdfLink) {
            msg = msg
                ? msg + '\n\n📄 *Invoice PDF:*\n' + pdfLink
                : '📄 *Invoice PDF:*\n' + pdfLink;
        }

        if (!msg) return;

        await client.sendMessage(num, msg);
        console.log(`[SENT] ${username} → ${num} | pdf: ${pdfLink || 'none'}`);

        // Deduct credit and log
        users[username].credits -= 1;
        if (!users[username].messages) users[username].messages = [];
        users[username].messages.unshift({
            id: uuidv4(), to: buf.mobile,
            message: (combined||'[PDF]').substring(0,120),
            status: 'sent', sentAt: new Date().toISOString(),
            pdfLink: pdfLink || null
        });
        if (users[username].messages.length > 500) users[username].messages.length = 500;
        saveUsers(users);

    } catch (err) {
        console.error('[FLUSH ERROR]', err.message);
    }
}

// ── Scan ALL params for a Windows file path (BUSY sends PDF path as a text param) ──
function findFilePath(body, query) {
    const all = Object.values(body || {}).concat(Object.values(query || {}));
    for (const val of all) {
        if (typeof val !== 'string') continue;
        const v = val.trim();
        // Match anything that looks like a Windows path ending in a file extension
        if (/^[A-Za-z]:\\/.test(v) || /^[A-Za-z]:\//.test(v) || v.toLowerCase().includes('busywin')) {
            const normalized = v.replace(/\//g, '\\');
            console.log(`[PATH SCANNER] Found potential file path: ${normalized}`);
            if (fs.existsSync(normalized)) {
                console.log(`[PATH SCANNER] File EXISTS: ${normalized}`);
                return normalized;
            } else {
                console.warn(`[PATH SCANNER] File NOT found on disk: ${normalized}`);
            }
        }
    }
    return null;
}
// ── Direct send helper (used when PDF path + mobile arrive together) ──────────
async function flushChunks_direct(username, user, mobile, text, filePath) {
    if (!user.active || user.credits <= 0) return;
    const st = waStatus.get(username) || {};
    if (!st.connected) return;
    const client = waClients.get(username);
    if (!client) return;
    try {
        const num = mobile.replace(/[^0-9]/g,'') + '@c.us';
        let pdfLink = null;

        if (filePath && fs.existsSync(filePath)) {
            const ext  = path.extname(filePath) || '.pdf';
            const fn   = Date.now() + '_' + uuidv4().replace(/-/g,'').substr(0,8) + ext;
            const dest = path.join(PDF_DIR, fn);
            fs.copyFileSync(filePath, dest);
            pdfLink = `${getBaseUrl()}/download/${fn}?name=Invoice`;
            console.log(`[PDF DIRECT] Hosted: ${pdfLink}`);
        }

        let msg = text || '';
        if (pdfLink) msg = msg ? msg + '\n\n📄 *Invoice PDF:*\n' + pdfLink : '📄 *Invoice PDF:*\n' + pdfLink;
        if (!msg) return;

        await client.sendMessage(num, msg);
        console.log(`[SENT DIRECT] ${username} → ${num} | pdf: ${pdfLink || 'none'}`);
        users[username].credits -= 1;
        if (!users[username].messages) users[username].messages = [];
        users[username].messages.unshift({ id:uuidv4(), to:mobile, message:(text||'[PDF]').substring(0,120), status:'sent', sentAt:new Date().toISOString(), pdfLink });
        if (users[username].messages.length > 500) users[username].messages.length = 500;
        saveUsers(users);
    } catch(e) { console.error('[DIRECT SEND ERROR]', e.message); }
}

function parseBusboyUpload(req) {
    return new Promise((resolve) => {
        const fields = {};
        let savedPath = null;
        let fileWriteDone = false;
        let busboyDone   = false;

        function tryResolve() {
            if (busboyDone && (savedPath === null || fileWriteDone)) {
                resolve({ fields, savedPath });
            }
        }

        try {
            const bb = Busboy({ headers: req.headers, limits: { fileSize: 25 * 1024 * 1024 } });

            bb.on('field', (name, val) => {
                fields[name] = val;
                console.log(`[BUSBOY FIELD] ${name} = ${val.substring(0,80)}`);
            });

            bb.on('file', (fieldName, stream, info) => {
                const ext  = (info.filename && path.extname(info.filename)) || '.pdf';
                const name = Date.now() + '_busy' + ext;
                savedPath  = path.join(UPLOADS_DIR, name);
                const ws   = fs.createWriteStream(savedPath);

                stream.pipe(ws);

                ws.on('finish', () => {
                    const size = fs.statSync(savedPath).size;
                    console.log(`[BUSBOY FILE] Saved: ${savedPath} | size: ${size} bytes | mime: ${info.mimeType}`);
                    if (size === 0) {
                        // Empty file — discard
                        fs.unlinkSync(savedPath);
                        savedPath = null;
                    }
                    fileWriteDone = true;
                    tryResolve();
                });

                ws.on('error', (err) => {
                    console.error('[BUSBOY FILE WRITE ERROR]', err.message);
                    savedPath     = null;
                    fileWriteDone = true;
                    tryResolve();
                });
            });

            bb.on('finish', () => {
                busboyDone = true;
                tryResolve();
            });

            bb.on('error', (err) => {
                console.error('[BUSBOY ERROR]', err.message);
                busboyDone = true;
                tryResolve();
            });

            req.pipe(bb);

        } catch (e) {
            console.error('[BUSBOY INIT ERROR]', e.message);
            resolve({ fields, savedPath: null });
        }
    });
}

// ── Step 3: Universal BUSY handler ───────────────────────────────────────────
async function handleBusyRequest(req, res) {
    const isMultipart = (req.headers['content-type'] || '').includes('multipart/form-data');

    let body   = req.body  || {};
    let query  = req.query || {};
    let uploadedFile = null;

    // Parse multipart (PDF upload) with busboy
    if (isMultipart && req.method === 'POST') {
        const parsed = await parseBusboyUpload(req);
        body         = Object.assign({}, body, parsed.fields);
        uploadedFile = parsed.savedPath;
    }

    // Extract params (BUSY uses: LicenseNo, ApiPin, MobileNo, Msg)
    // Log ALL params so we can see exactly what BUSY sends
    console.log('\n[BUSY RAW] body :', JSON.stringify(body));
    console.log('[BUSY RAW] query:', JSON.stringify(query));

    const licenseNo = body.LicenseNo || body.userid  || body.licenseNo || query.LicenseNo || query.userid  || query.licenseNo;
    const apiPin    = body.ApiPin    || body.pin      || body.apiPin    || query.ApiPin    || query.pin     || query.apiPin;
    const apiKey    = body.apiKey    || body.ApiKey   || query.apiKey   || query.ApiKey    || req.headers['x-api-key'];
    const rawMobile = body.MobileNo  || body.phone    || body.number    || body.mobile     ||
                      query.MobileNo || query.phone   || query.number   || query.mobile    || '';
    const mobile    = rawMobile.toString().replace(/[{}]/g,'').replace(/\s/g,'').replace(/[^0-9+]/g,'');
    const text      = body.Msg || body.message || body.Message || body.msg ||
                      query.Msg || query.message || query.Message || query.msg;

    // Scan ALL params for a Windows file path BUSY may have sent
    const paramFilePath = findFilePath(body, query);
    if (paramFilePath) uploadedFile = paramFilePath;

    console.log(`\n[BUSY] method=${req.method} | mobile=${mobile||'(none)'} | text=${text ? text.substring(0,60)+'...' : '(none)'} | file=${uploadedFile||'(none)'}`);

    // ── CASE 1: PDF path + real mobile in same request → send immediately ─────
    if (uploadedFile && mobile && mobile.length >= 10) {
        const pdfKey = (licenseNo || apiKey || 'unknown');
        const f = getUserByPinLicense(licenseNo, apiPin) || (apiKey ? getUserByApiKey(apiKey) : null);
        if (f) {
            await flushChunks_direct(f.username, f.user, mobile, text || '', uploadedFile);
            return res.json({ success: true, message: 'PDF sent' });
        }
    }

    // ── CASE 2: PDF arrived but mobile is placeholder → queue for text chunks ─
    if (uploadedFile && isMultipart) {
        const pdfKey = (licenseNo || apiKey || 'unknown');
        pendingPDFs.set(pdfKey, { filePath: uploadedFile, ts: Date.now() });
        console.log(`[PDF QUEUED] key=${pdfKey} | file=${uploadedFile}`);

        // Auto-expire: if no text chunks arrive within 5 seconds, send PDF link alone
        setTimeout(async () => {
            if (!pendingPDFs.has(pdfKey)) return; // already consumed by text chunks
            const pending = pendingPDFs.get(pdfKey);
            pendingPDFs.delete(pdfKey);
            console.log(`[PDF FALLBACK] No text arrived — sending PDF link only for key=${pdfKey}`);

            const f = getUserByPinLicense(licenseNo, apiPin) ||
                      (apiKey ? getUserByApiKey(apiKey) : null);
            if (!f) return;

            const { username, user } = f;
            if (!user.active || user.credits <= 0) return;
            const st = waStatus.get(username) || {};
            if (!st.connected) return;
            const client = waClients.get(username);
            if (!client) return;

            // We don't know real mobile yet — scan recent chunkBuffers or skip
            // Instead broadcast to all recent chunk sessions for this user
            // Check if any chunk buffer for this user appeared in last 10 sec
            let sentTo = 0;
            for (const [ck, cbuf] of chunkBuffers.entries()) {
                if (ck.startsWith(pdfKey + '_')) {
                    cbuf.pdfPath = pending.filePath;
                    console.log(`[PDF LATE ATTACH] Found chunk buffer: ${ck}`);
                    sentTo++;
                }
            }
            if (sentTo > 0) return; // will be sent when chunks flush

            // No chunk buffer found — try to send PDF-only using most recent message mobile
            const recentMsg = (users[username].messages || [])[0];
            if (!recentMsg) return;
            try {
                const num  = recentMsg.to.replace(/[^0-9]/g,'') + '@c.us';
                const ext  = path.extname(pending.filePath) || '.pdf';
                const fn   = Date.now() + '_' + uuidv4().replace(/-/g,'').substr(0,8) + ext;
                const dest = path.join(PDF_DIR, fn);
                fs.copyFileSync(pending.filePath, dest);
                try { fs.unlinkSync(pending.filePath); } catch(e) {}
                const link = `${getBaseUrl()}/download/${fn}?name=Invoice`;
                await client.sendMessage(num, '📄 *Invoice PDF:*\n' + link);
                console.log(`[PDF ONLY SENT] → ${num} | ${link}`);
                users[username].credits -= 1;
                users[username].messages.unshift({ id:uuidv4(), to:recentMsg.to, message:'[PDF Only]', status:'sent', sentAt:new Date().toISOString(), pdfLink:link });
                saveUsers(users);
            } catch(e) { console.error('[PDF FALLBACK SEND ERROR]', e.message); }
        }, 5000);

        return res.json({ success: true, message: 'PDF received, waiting for text' });
    }

    // ── TEXT GET chunks: buffer and combine ───────────────────────────────────
    if (text && mobile) {
        const userKey  = (licenseNo || apiKey || 'unknown');
        const chunkKey = userKey + '_' + mobile;

        if (!chunkBuffers.has(chunkKey)) {
            // First chunk — check if a PDF is waiting for this licenseNo
            let pdfPath = null;
            if (pendingPDFs.has(userKey)) {
                pdfPath = pendingPDFs.get(userKey).filePath;
                pendingPDFs.delete(userKey);
                console.log(`[PDF MATCHED] Attached to chunks for ${mobile}`);
            }
            chunkBuffers.set(chunkKey, { chunks: [], pdfPath, mobile, licenseNo, apiPin, apiKey, timer: null });
        }

        const buf = chunkBuffers.get(chunkKey);
        buf.chunks.push(text);

        // Reset 700ms timer on each new chunk
        if (buf.timer) clearTimeout(buf.timer);
        buf.timer = setTimeout(() => flushChunks(chunkKey), 700);

        return res.json({ success: true, message: 'chunk buffered' });
    }

    // ── Fallback: direct single message (non-BUSY API calls) ─────────────────
    if (!mobile) return res.status(400).json({ error: 'MobileNo required' });
    if (!text)   return res.status(400).json({ error: 'Msg required' });

    let username, user;
    if (apiKey) {
        const f = getUserByApiKey(apiKey);
        if (!f) return res.status(401).json({ error: 'Invalid API key' });
        username = f.username; user = f.user;
    } else if (licenseNo && apiPin) {
        const f = getUserByPinLicense(licenseNo, apiPin);
        if (!f) return res.status(401).json({ error: 'Invalid LicenseNo or ApiPin' });
        username = f.username; user = f.user;
    } else if (req.session && req.session.user) {
        username = req.session.user; user = users[username];
    } else {
        return res.status(401).json({ error: 'Auth required' });
    }

    if (!user.active)      return res.status(403).json({ error: 'Account inactive' });
    if (user.credits <= 0) return res.status(402).json({ error: 'Insufficient credits' });
    const st = waStatus.get(username) || {};
    if (!st.connected) return res.status(400).json({ error: 'WhatsApp not connected' });
    const client = waClients.get(username);
    if (!client) return res.status(500).json({ error: 'WA client not found' });

    try {
        const num = mobile.replace(/[^0-9]/g,'') + '@c.us';
        await client.sendMessage(num, text);
        users[username].credits -= 1;
        if (!users[username].messages) users[username].messages = [];
        users[username].messages.unshift({ id:uuidv4(), to:mobile, message:text.substring(0,120), status:'sent', sentAt:new Date().toISOString(), pdfLink:null });
        if (users[username].messages.length > 500) users[username].messages.length = 500;
        saveUsers(users);
        return res.json({ success: true, message: 'Message sent', credits_remaining: users[username].credits });
    } catch (err) {
        console.error('[SEND ERROR]', err.message);
        return res.status(500).json({ error: 'Failed to send', details: err.message });
    }
}

// Register all BUSY endpoints
['get','post'].forEach(method => {
    ['/api/SendMsg', '/api/send', '/api/whatsapp/send'].forEach(route => {
        app[method](route, handleBusyRequest);
    });
});

// ─── START ────────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║        WA Cloud Platform - READY!        ║');
    console.log(`║  URL  : http://localhost:${PORT}             ║`);
    console.log('║  Login: superadmin / admin@123           ║');
    console.log('╚══════════════════════════════════════════╝\n');

    // ── Try to start ngrok for public PDF links ───────────────────────────────
    // Install once with: npm install ngrok
    // Then PDF links will work for ANYONE over the internet
    if (!process.env.BASE_URL) {
        try {
            const ngrok = require('ngrok');
            const url   = await ngrok.connect(PORT);
            // Override BASE_URL so all new PDF links use public URL
            global.NGROK_URL = url;
            console.log('\n╔══════════════════════════════════════════════════╗');
            console.log('║  🌐 NGROK PUBLIC URL ACTIVE                      ║');
            console.log(`║  ${url.padEnd(48)} ║`);
            console.log('║  PDF links will work for ALL customers ✓         ║');
            console.log('╚══════════════════════════════════════════════════╝\n');
        } catch(e) {
            console.log('[INFO] ngrok not available — PDF links work on local network only.');
            console.log('[INFO] To enable internet links: npm install ngrok\n');
        }
    }
});
