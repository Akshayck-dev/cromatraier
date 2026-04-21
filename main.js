const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

// --- DATABASE ACCESS ---
const db = require('./db');

app.setPath('userData', path.join(__dirname, 'electron_data'));
app.disableHardwareAcceleration();

// --- IPC HANDLERS ---
ipcMain.handle('db-get', async (event, sql, params) => {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
});

ipcMain.handle('db-all', async (event, sql, params) => {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
    });
});

ipcMain.handle('db-run', async (event, sql, params) => {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
});

ipcMain.handle('db-exec', async (event, sql) => {
    return new Promise((resolve, reject) => {
        db.exec(sql, (err) => err ? reject(err) : resolve());
    });
});

ipcMain.handle('db-restore', async (event, backupPath) => {
    try {
        const dbPath = path.join(__dirname, 'database.db');
        
        // 1. Close connection
        await db.close();
        
        // 2. Replace file
        fs.copyFileSync(backupPath, dbPath);
        
        // 3. Inform renderer and reload
        // Since we closed the DB, the parent process needs a fresh start
        event.sender.send('restore-success');
        
        // Re-run the main script or just reload? 
        // Best approach in simple Electron setups is to reload window.
        // But main process still has the old 'db' module required.
        // Let's reload everything.
        app.relaunch();
        app.exit(0);
        
        return { success: true };
    } catch (err) {
        console.error("RESTORE ERROR:", err);
        throw err;
    }
});

function logCrash(error) {
    const logPath = path.join(app.getPath('userData'), 'crash_report.txt');
    const msg = `[${new Date().toISOString()}] ${error.stack || error}\n`;
    if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, "");
    fs.appendFileSync(logPath, msg);
    console.error("CRASH LOGGED:", error);
}

function createWindow() {
    try {
        const win = new BrowserWindow({
            width: 1200,
            height: 900,
            backgroundColor: '#111827',
            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
                webSecurity: false
            }
        });

        win.loadFile('index.html').catch(logCrash);
        
        // Disable DevTools and Menu Bar for production build
        win.setMenuBarVisibility(false);
        win.webContents.on('devtools-opened', () => {
            win.webContents.closeDevTools();
        });

        win.webContents.on('render-process-gone', (event, details) => {
            logCrash(`Renderer Process Gone: ${details.reason} (${details.exitCode})`);
        });

    } catch (e) {
        logCrash(e);
    }
}

app.whenReady().then(createWindow).catch(logCrash);

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

