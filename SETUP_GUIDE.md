# Easy Step-by-Step Setup Guide — Astor TeleDrive

Follow these 5 simple steps to download, set up, and run **Aster TeleDrive** on Windows in under 2 minutes — **no coding needed**.

---

## Step 1: Install Node.js (One-Time)
1. Go to [https://nodejs.org](https://nodejs.org) and download **LTS** (Node.js **v22.5 or newer**).
2. Install it with default settings.

*(Optional — recommended for 5 GB+ files directly inside Windows File Explorer)*  
Open PowerShell and run:
```powershell
winget install WinFsp.WinFsp
winget install Rclone.Rclone
```

---

## Step 2: Download Aster TeleDrive
- Click the green **`<> Code`** button at the top of the GitHub repo → **Download ZIP** → extract the folder anywhere (e.g. `Documents\Astor-TeleDrive`).
- Or clone with Git:
  ```bash
  git clone https://github.com/Azer-Writes/Astor-TeleDrive.git
  ```

---

## Step 3: Double-Click `start-televault.bat`
- First launch automatically installs the 2 tiny dependencies (`telegram` and `qrcode`).
- Starts the lightweight engine (~78 MB RAM) and automatically opens your browser at:  
  **`http://127.0.0.1:49201`** *(Dashboard UI — note the last digit is **`1`**, not `0`!)*

---

## Step 4: Create Your Master Password
1. Enter a strong password (min 6 characters) twice and click **Create Encrypted Vault**.
2. **Important:** Your password is never stored anywhere. If you forget it, zero-knowledge `AES-256-GCM` encryption means nobody can recover your files.
3. You can immediately test uploading, searching, and previewing files in **Offline Test Mode**!

---

## Step 5: Connect Telegram & Mount `T:` Drive
### A) Connect Telegram (QR Login)
1. Open [https://my.telegram.org](https://my.telegram.org) in your browser and log in with your phone number.
2. Go to **API development tools** → create an app (Platform: **Desktop**).
3. Copy your **`api_id`** and **`api_hash`** *(keep `api_hash` private — never share it or commit it to Git)*.
4. In Aster TeleDrive Dashboard → click **🔗 Telegram Login** → paste `api_id` & `api_hash` → click **Generate QR Login Code**.
5. On your phone: **Telegram → Settings → Devices → Link Desktop Device** → scan the QR code.

### B) Mount as a Pen Drive (`T:` in Windows File Explorer)
- Click **Mount T:** in the top-right of the dashboard (or run `mount-drive.bat`).
- With **WinFsp + rclone** installed, `T:` appears as **"TeleVault (Encrypted)"** with high-speed VFS caching and no 50 MB limit.
- To disconnect later, click **Unmount Drive** or run `unmount-drive.bat`.

---

## Troubleshooting
- **Browser shows "Open the dashboard and unlock your vault first":**  
  You opened port **`49200`** (WebDAV drive port). Open **`http://127.0.0.1:49201`** instead!
- **Explorer shows "Opening these files might be harmful" or ZIP "Access denied":**  
  Windows treats `http://127.0.0.1` (`DavWWWRoot`) as an untrusted Internet Zone and blocks `zipfldr.dll` extraction over `WebClient`. **Fix:** Install **WinFsp + rclone** (`winget install WinFsp.WinFsp` and `winget install Rclone.Rclone`), then unmount and click **Mount T:** again — `T:` becomes a true local filesystem with zero warnings, full `.zip` extraction, and no 50 MB limit!
- **Explorer shows `DavWWWRoot` and your local `C:` disk size (e.g. 237 GB):**  
  That's normal when using Windows' built-in WebDAV client without `WinFsp + rclone`. Install them (Step 1) and remount.
- **Want to stop Aster TeleDrive cleanly?**  
  Close the terminal window running `start-televault.bat` (or press `Ctrl+C`).
- **Back up your folder tree before changing PCs:**  
  Go to **Settings & Mount → Backup Manifest to Channel**. Your encrypted folder index & keys can be restored on a new PC using just your master password.
