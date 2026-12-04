// Backline desktop shell: spawns the Python backend, then shows it in a native window.
const { app, BrowserWindow, session, dialog } = require('electron');
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const path = require('path');
const net = require('net');

const APP_DIR = path.join(__dirname, '..');      // repo root (server.py, run.sh)
const DEFAULT_PORT = 8642;

let backendProc = null;   // set when WE spawned the backend (then we own it)
let port = DEFAULT_PORT;
let mainWindow = null;

// Allow autoplay (the count-in and playback start from our own ceremony flow).
// NOTE: the ozone/Wayland platform choice must be a real CLI argument
// (ozone_platform_x11 init happens before JS runs) — backline.sh passes it.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function freePort(start) {
  return new Promise((resolve) => {
    const probe = (p) => {
      const srv = net.createServer();
      srv.once('error', () => probe(p + 1));
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, '127.0.0.1');
    };
    probe(start);
  });
}

function healthy(p, timeoutMs = 90_000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port: p, path: '/api/health', timeout: 1500 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => {});
      req.on('timeout', () => req.destroy());
      setTimeout(() => (Date.now() - started > timeoutMs ? resolve(false) : tick()), 700);
    };
    tick();
  });
}

async function ensureBackend() {
  // Is something already serving Backline on the default port?
  const already = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: DEFAULT_PORT, path: '/api/health', timeout: 1200 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
  if (already) { port = DEFAULT_PORT; return null; } // reuse a running instance

  port = await freePort(DEFAULT_PORT);
  const runSh = path.join(APP_DIR, 'run.sh');
  const cmd = ['bash', runSh];
  try {
    execFileSync('bash', ['-n', runSh]); // syntax check so we fail with a clear error
  } catch (e) {
    dialog.showErrorBox('Backline', `run.sh looks broken:\n${e.message}`);
    app.exit(1);
    return null;
  }
  const proc = spawn(cmd[0], cmd.slice(1), {
    cwd: APP_DIR,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });
  proc.stdout.on('data', (d) => process.stdout.write(`[backend] ${d}`));
  proc.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));
  proc.on('exit', (code) => {
    backendProc = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      dialog.showErrorBox('Backline', `The Backline server exited (code ${code}).\nCheck the terminal for details, then restart the app.`);
      app.quit();
    }
  });
  backendProc = proc;
  return proc;
}

function killBackend() {
  if (!backendProc) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-backendProc.pid, 'SIGTERM'); // negative pid kills run.sh's whole group
    } else {
      backendProc.kill();
    }
  } catch { /* already gone */ }
  backendProc = null;
}

async function createWindow() {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media'); // microphone for the tuner; nothing else
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: 'Backline',
    backgroundColor: '#0e1013',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(async () => {
  const proc = await ensureBackend();
  if (proc !== null) { // we own it: wait until healthy
    const ok = await healthy(port);
    if (!ok) {
      dialog.showErrorBox('Backline', 'The Backline server did not become ready in time.\nRun ./run.sh in a terminal to see the error.');
      app.exit(1);
      return;
    }
  }
  await createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  killBackend();
  app.quit();
});
app.on('before-quit', killBackend);
process.on('exit', killBackend);
