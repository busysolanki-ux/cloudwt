# WA Cloud - WhatsApp Messaging Platform

Your own WhatsApp messaging platform, just like iRocket!

## 🚀 Quick Start
1. Extract this ZIP
2. Double-click `START.bat`
3. Open browser → http://localhost:3000
4. Login: `superadmin` / `admin@123`

## 👤 Super Admin Features
- Create & manage users
- Assign credits to users
- View all messages
- Enable/disable accounts
- See WhatsApp connection status

## 👥 User Features
- Connect personal WhatsApp via QR scan
- Send messages from dashboard
- View message logs
- API access with License No + API PIN

## 🔗 BUSY Software Integration
In BUSY WhatsApp/SMS Configuration, use this URL:
```
http://localhost:3000/api/SendMsg?LicenseNo=YOUR_LICENSE&ApiPin=YOUR_PIN&MobileNo={mobile}&Msg={message}
```
(Get your LicenseNo and ApiPin from the API Details page in your dashboard)

## 🛠 API Reference
**POST** `/api/send`
```json
{ "number": "919876543210", "message": "Hello!", "apiKey": "YOUR_API_KEY" }
```

**GET** `/api/SendMsg` (BUSY Software style)
```
/api/SendMsg?LicenseNo=WA-0001&ApiPin=XXXXXXXX&MobileNo=919876543210&Msg=Hello
```

## 📁 Files
- `server.js` - Main backend
- `public/login.html` - Login page
- `public/dashboard.html` - User dashboard
- `public/admin.html` - Admin panel
- `data/users.json` - User database (auto-created)
- `.env` - Configuration
