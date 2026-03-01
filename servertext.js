const express = require('express');
const session = require('express-session');
const bodyParser = require('body-parser');
const path = require('path');
const bcrypt = require('bcryptjs');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const multer = require('multer');
const { MessageMedia } = require('whatsapp-web.js');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'users.json');

if (!fs.existsSync(path.join(__dirname, 'data'))) {
    fs.mkdirSync(path.join(__dirname, 'data'));
}
if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
    fs.mkdirSync(path.join(__dirname, 'uploads'));
}

// Multer — accept PDF and image uploads from BUSY
// BUSY may send the file under any field name: pdf, file, attachment, document
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(__dirname, 'uploads')),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.pdf';
        cb(null, Date.now() + '_' + file.fieldname + ext);
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 20 * 1024 * 1024 }, // 20MB max
    fileFilter: (req, file, cb) => { cb(null, true); } // Accept all file types
});
// Accept ANY single file field name BUSY might use
const uploadAny = upload.any();

function generatePin() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    return Array.from({length: 8}, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function generateLicenseNo(users) {
    return 'WA-' + String(Object.keys(users).length + 1).padStart(4, '0');
}

function loadUsers() {
    if (fs.existsSync(DATA_FILE)) {
        try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch(e) {}
    }
    const defaultUsers = {
        'superadmin': {
            username: 'superadmin',
            password: bcrypt.hashSync(process.env.SUPER_ADMIN_PASS || 'admin@123', 10),
            role: 'superadmin',
            companyName: 'WA Cloud Admin',
            email: 'admin@wacloud.com',
            mobile: '',
            licenseNo: 'WA-0001',
            apiPin: generatePin(),
            apiKey: 'wacloud_superadmin_' + uuidv4().replace(/-/g,'').substr(0,16),
            credits: 999999,
            active: true,
            createdAt: new Date().toISOString(),
            messages: []
        }
    };
    saveUsers(defaultUsers);
    return defaultUsers;
}

function saveUsers(users) {
    const toSave = {};
    for (const [k, v] of Object.entries(users)) {
        toSave[k] = { ...v };
        delete toSave[k].waClient;
        delete toSave[k].qrCode;
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(toSave, null, 2));
}

let users = loadUsers();
const waClients = new Map();
const waStatus  = new Map();

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use(session({
    secret: process.env.SESSION_SECRET || 'wacloud-secret-2024',
    resave: false,
    saveUninitialized: false,
    cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 }
}));

function requireLogin(req, res, next) {
    if (req.session.user && users[req.session.user]) return next();
    res.status(401).json({ error: 'Not authenticated' });
}
function requireAdmin(req, res, next) {
    const u = users[req.session.user];
    if (u && (u.role === 'superadmin' || u.role === 'admin')) return next();
    res.status(403).json({ error: 'Admin access required' });
}
function getUserByApiKey(apiKey) {
    for (const [username, u] of Object.entries(users)) {
        if (u.apiKey === apiKey) return { username, user: u };
    }
    return null;
}
function getUserByPinLicense(licenseNo, apiPin) {
    for (const [username, u] of Object.entries(users)) {
        if (u.licenseNo === licenseNo && u.apiPin === apiPin) return { username, user: u };
    }
    return null;
}

// Pages
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// Auth
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    const user = users[username];
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });
    if (!user.active) return res.status(403).json({ error: 'Account inactive. Contact admin.' });
    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
    req.session.user = username;
    res.json({ success: true, role: user.role });
});
app.post('/api/logout', (req, res) => { req.session.destroy(); res.json({ success: true }); });

app.get('/api/me', requireLogin, (req, res) => {
    const u = users[req.session.user];
    const st = waStatus.get(req.session.user) || {};
    res.json({
        username: u.username, companyName: u.companyName, email: u.email, mobile: u.mobile,
        licenseNo: u.licenseNo, apiPin: u.apiPin, apiKey: u.apiKey, credits: u.credits,
        role: u.role, active: u.active, createdAt: u.createdAt,
        waConnected: st.connected || false, waPhone: st.phone || null,
        messageCount: (u.messages || []).length
    });
});

// Admin stats
app.get('/api/admin/stats', requireLogin, requireAdmin, (req, res) => {
    res.json({
        totalUsers: Object.keys(users).length,
        activeUsers: Object.values(users).filter(u => u.active).length,
        connectedWA: waClients.size,
        totalMessages: Object.values(users).reduce((s,u) => s+(u.messages||[]).length, 0),
        totalCredits: Object.values(users).reduce((s,u) => s+(u.credits||0), 0)
    });
});

// Admin users list
app.get('/api/admin/users', requireLogin, requireAdmin, (req, res) => {
    res.json(Object.values(users).map(u => ({
        username: u.username, companyName: u.companyName, email: u.email, mobile: u.mobile,
        licenseNo: u.licenseNo, apiPin: u.apiPin, apiKey: u.apiKey, credits: u.credits,
        role: u.role, active: u.active, createdAt: u.createdAt,
        waConnected: (waStatus.get(u.username)||{}).connected || false,
        messageCount: (u.messages||[]).length
    })));
});

// Create user
app.post('/api/admin/users', requireLogin, requireAdmin, async (req, res) => {
    const { username, password, companyName, email, mobile, credits, role } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
    if (users[username]) return res.status(400).json({ error: 'Username already exists' });
    users[username] = {
        username, password: await bcrypt.hash(password, 10),
        role: role || 'user', companyName: companyName || username,
        email: email || '', mobile: mobile || '',
        licenseNo: generateLicenseNo(users), apiPin: generatePin(),
        apiKey: 'wacloud_' + username + '_' + uuidv4().replace(/-/g,'').substr(0,12),
        credits: parseInt(credits)||1000, active: true,
        createdAt: new Date().toISOString(), messages: []
    };
    saveUsers(users);
    const u = {...users[username]}; delete u.password;
    res.json({ success: true, user: u });
});

// Edit user
app.put('/api/admin/users/:username', requireLogin, requireAdmin, async (req, res) => {
    const { username } = req.params;
    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    const { companyName, email, mobile, credits, active, role, password } = req.body;
    if (companyName !== undefined) users[username].companyName = companyName;
    if (email !== undefined) users[username].email = email;
    if (mobile !== undefined) users[username].mobile = mobile;
    if (credits !== undefined) users[username].credits = parseInt(credits);
    if (active !== undefined) users[username].active = active;
    if (role !== undefined && username !== 'superadmin') users[username].role = role;
    if (password) users[username].password = await bcrypt.hash(password, 10);
    saveUsers(users);
    res.json({ success: true });
});

// Delete user
app.delete('/api/admin/users/:username', requireLogin, requireAdmin, (req, res) => {
    const { username } = req.params;
    if (username === 'superadmin') return res.status(403).json({ error: 'Cannot delete superadmin' });
    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    if (waClients.has(username)) { waClients.get(username).destroy().catch(()=>{}); waClients.delete(username); waStatus.delete(username); }
    delete users[username];
    saveUsers(users);
    res.json({ success: true });
});

// Credits
app.post('/api/admin/users/:username/credits', requireLogin, requireAdmin, (req, res) => {
    const { username } = req.params;
    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    const { amount, action } = req.body;
    users[username].credits = action === 'set' ? parseInt(amount) : users[username].credits + parseInt(amount);
    saveUsers(users);
    res.json({ success: true, credits: users[username].credits });
});

// WhatsApp init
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
        client.on('qr', async (qr) => { waStatus.set(username, { connected: false, qrCode: await qrcode.toDataURL(qr), phone: null }); });
        client.on('ready', () => {
            const phone = client.info?.wid?.user || 'Unknown';
            waStatus.set(username, { connected: true, qrCode: null, phone });
            console.log(`[WA] ${username} connected - ${phone}`);
        });
        client.on('authenticated', () => console.log(`[WA] ${username} authenticated`));
        client.on('disconnected', (r) => { waStatus.set(username,{connected:false,qrCode:null,phone:null}); waClients.delete(username); console.log(`[WA] ${username} disconnected: ${r}`); });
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

// Core send function — supports text + optional PDF/file attachment
async function handleSend(username, user, mobile, text, res, filePath) {
    if (!user.active) return res.status(403).json({ error: 'Account inactive' });
    if (user.credits <= 0) return res.status(402).json({ error: 'Insufficient credits. Contact admin.' });
    const st = waStatus.get(username) || {};
    if (!st.connected) return res.status(400).json({ error: 'WhatsApp not connected. Please scan QR in dashboard.' });
    const client = waClients.get(username);
    if (!client) return res.status(500).json({ error: 'WhatsApp client not found' });
    try {
        // Strip curly braces BUSY sends e.g. {8112272291} and clean number
        const num = mobile.toString().replace(/[{}]/g,'').replace(/\s/g,'').replace(/[^0-9+]/g,'') + '@c.us';

        if (filePath && fs.existsSync(filePath)) {
            // Send file (PDF/image) as WhatsApp attachment
            const fileData   = fs.readFileSync(filePath);
            const base64Data = fileData.toString('base64');
            const mimeType   = filePath.toLowerCase().endsWith('.pdf') ? 'application/pdf'
                             : filePath.toLowerCase().endsWith('.png')  ? 'image/png'
                             : filePath.toLowerCase().endsWith('.jpg') || filePath.toLowerCase().endsWith('.jpeg') ? 'image/jpeg'
                             : 'application/octet-stream';
            const fileName   = path.basename(filePath);
            const media      = new MessageMedia(mimeType, base64Data, fileName);

            // Send file first
            await client.sendMessage(num, media, { caption: text || '' });
            console.log(`[SEND+PDF] ${username} → ${num} | file: ${fileName}`);

            // Clean up ONLY if it was uploaded to our server (not BUSY's local path)
            const uploadsDir = path.join(__dirname, 'uploads');
            if (filePath.startsWith(uploadsDir)) {
                fs.unlink(filePath, () => {});
            }
        } else {
            // Text only
            await client.sendMessage(num, text);
            console.log(`[SEND] ${username} → ${num}`);
        }

        users[username].credits -= 1;
        if (!users[username].messages) users[username].messages = [];
        users[username].messages.unshift({
            id: uuidv4(), to: mobile, message: text || '[File]',
            status: 'sent', sentAt: new Date().toISOString(),
            hasFile: !!filePath
        });
        if (users[username].messages.length > 500) users[username].messages = users[username].messages.slice(0, 500);
        saveUsers(users);
        res.json({ success: true, message: 'Message sent', credits_remaining: users[username].credits });
    } catch (err) {
        console.error('[SEND ERROR]', err.message);
        res.status(500).json({ error: 'Failed to send', details: err.message });
    }
}

// ── REQUEST SPY — logs every incoming request to the server ──────────────────
app.use((req, res, next) => {
    if (req.path.includes('/api/')) {
        console.log('\n========= INCOMING REQUEST =========');
        console.log('METHOD :', req.method);
        console.log('PATH   :', req.path);
        console.log('QUERY  :', JSON.stringify(req.query));
        console.log('BODY   :', JSON.stringify(req.body));
        console.log('HEADERS:', JSON.stringify(req.headers));
        console.log('====================================\n');
    }
    next();
});

// ── UNIVERSAL SEND HANDLER ───────────────────────────────────────────────────
// Supports ALL param formats:
// BUSY Software sends: userid=LicenseNo, pin=ApiPin, phone=mobile, message=text
// Direct API sends:    apiKey, number, message
// iRocket style:       LicenseNo, ApiPin, MobileNo, Msg
function extractParams(req) {
    const b = req.body  || {};
    const q = req.query || {};
    return {
        mobile:     (b.phone      || b.number    || b.MobileNo  || b.mobile  ||
                    q.phone      || q.number     || q.MobileNo  || q.mobile  || '').toString().replace(/[{}]/g,'').trim() || undefined,
        text:       b.message    || b.Message   || b.Msg       || b.msg     ||
                    q.message    || q.Message    || q.Msg       || q.msg,
        apiKey:     b.apiKey     || b.ApiKey    ||
                    q.apiKey     || q.ApiKey    || req.headers['x-api-key'],
        licenseNo:  b.userid     || b.LicenseNo || b.licenseNo ||
                    q.userid     || q.LicenseNo || q.licenseNo,
        apiPin:     b.pin        || b.ApiPin    || b.apiPin    ||
                    q.pin        || q.ApiPin    || q.apiPin,
        // BUSY sends PDF as a local file path parameter — check all common field names
        pdfPath:    b.pdfpath    || b.PDFPath   || b.PdfPath   || b.pdf      ||
                    b.filepath   || b.FilePath  || b.file      || b.File     ||
                    b.attachment || b.Attachment|| b.document  || b.Document ||
                    q.pdfpath    || q.PDFPath   || q.PdfPath   || q.pdf      ||
                    q.filepath   || q.FilePath  || q.file      || q.File     ||
                    q.attachment || q.Attachment|| q.document  || q.Document
    };
}

async function universalSend(req, res) {
    const { mobile, text, apiKey, licenseNo, apiPin, pdfPath } = extractParams(req);

    // Log ALL raw params so we can debug exactly what BUSY sends
    console.log('\n[BUSY API] ---- INCOMING ----');
    console.log('  mobile    :', mobile);
    console.log('  text      :', text);
    console.log('  licenseNo :', licenseNo);
    console.log('  apiPin    :', apiPin);
    console.log('  apiKey    :', apiKey);
    console.log('  pdfPath   :', pdfPath);
    console.log('  raw body  :', JSON.stringify(req.body));
    console.log('  raw query :', JSON.stringify(req.query));
    console.log('[BUSY API] ------------------\n');

    if (!mobile) {
        return res.status(400).json({ error: 'phone/number is required' });
    }
    if (!text && !pdfPath && !req.file) {
        return res.status(400).json({ error: 'message or attachment is required' });
    }

    let username, user;

    if (apiKey) {
        const f = getUserByApiKey(apiKey);
        if (!f) return res.status(401).json({ error: 'Invalid API key' });
        username = f.username; user = f.user;
    } else if (licenseNo && apiPin) {
        const f = getUserByPinLicense(licenseNo, apiPin);
        if (!f) return res.status(401).json({ error: 'Invalid userid(LicenseNo) or pin(ApiPin). Check your BUSY configuration.' });
        username = f.username; user = f.user;
    } else if (req.session && req.session.user) {
        username = req.session.user; user = users[username];
    } else {
        return res.status(401).json({ error: 'Auth required: provide apiKey OR userid+pin' });
    }

    // Priority: multipart uploaded file > BUSY local file path parameter
    let filePath = null;
    if (req.file) {
        // Multipart upload (file physically sent to server)
        filePath = req.file.path;
        console.log('[ATTACH] Multipart upload:', filePath);
    } else if (pdfPath) {
        // BUSY sends local Windows path e.g. C:\Busy21\PDF\invoice.pdf
        // Normalize path separators for cross-platform safety
        const normalizedPath = pdfPath.replace(/\\/g, path.sep).replace(/\//g, path.sep);
        if (fs.existsSync(normalizedPath)) {
            filePath = normalizedPath;
            console.log('[ATTACH] Local file path resolved:', filePath);
        } else {
            console.warn('[ATTACH] WARNING: pdfPath received but file not found on disk:', normalizedPath);
            // Continue without attachment rather than failing the whole send
        }
    }

    await handleSend(username, user, mobile, text || '', res, filePath);
}

// Register ALL endpoints — with multer to accept optional file upload from BUSY
// BUSY sends multipart/form-data when PDF is attached, plain form/json when not
function smartUpload(req, res, next) {
    const ct = req.headers['content-type'] || '';
    if (ct.includes('multipart/form-data')) {
        uploadAny(req, res, (err) => {
            if (err) {
                console.error('[UPLOAD ERROR]', err.message);
                return res.status(400).json({ error: 'File upload error: ' + err.message });
            }
            // Normalize: put first uploaded file into req.file
            if (req.files && req.files.length > 0) {
                req.file = req.files[0];
                console.log('[UPLOAD] File received:', req.file.originalname, '|', req.file.mimetype, '|', req.file.size, 'bytes');
            }
            next();
        });
    } else {
        next();
    }
}

app.get('/api/SendMsg',        smartUpload, (req, res) => universalSend(req, res));
app.post('/api/SendMsg',       smartUpload, (req, res) => universalSend(req, res));
app.get('/api/send',           smartUpload, (req, res) => universalSend(req, res));
app.post('/api/send',          smartUpload, (req, res) => universalSend(req, res));
app.get('/api/whatsapp/send',  smartUpload, (req, res) => universalSend(req, res));
app.post('/api/whatsapp/send', smartUpload, (req, res) => universalSend(req, res));

// Logs
app.get('/api/messages', requireLogin, (req, res) => { res.json((users[req.session.user].messages||[]).slice(0,100)); });
app.get('/api/admin/messages', requireLogin, requireAdmin, (req, res) => {
    const all = [];
    for (const [uname, u] of Object.entries(users)) {
        (u.messages||[]).forEach(m => all.push({...m, username: uname, company: u.companyName}));
    }
    all.sort((a,b) => new Date(b.sentAt)-new Date(a.sentAt));
    res.json(all.slice(0,200));
});

app.listen(PORT, () => {
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║        WA Cloud Platform - READY!        ║');
    console.log(`║  URL  : http://localhost:${PORT}             ║`);
    console.log('║  Login: superadmin / admin@123           ║');
    console.log('╚══════════════════════════════════════════╝\n');
});
