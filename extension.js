const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFile } = require("child_process");
const vscode = require("vscode");
const {
  LanguageClient,
  TransportKind,
  State,
  ErrorAction,
  CloseAction,
} = require("vscode-languageclient/node");

let client;
let startPromise = null;
let outputChannel;
let terminal;
let statusBar;
let prompting = false;

function isExistingFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function getWorkspaceRoot() {
  const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (ws) return ws;
  const active = vscode.window.activeTextEditor?.document.fileName;
  if (active && path.isAbsolute(active)) return path.dirname(active);
  return os.homedir();
}

function findInPath(binName) {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, binName);
    if (isExistingFile(cand)) return cand;
  }
  return "";
}

function resolveCompiler() {
  const cfg = vscode.workspace.getConfiguration("al");
  const configured = (cfg.get("compilerPath") || cfg.get("server.path") || "").trim();
  if (configured) {
    if (isExistingFile(configured)) return { path: configured, configured: true };
    if (!path.isAbsolute(configured) && !configured.includes(path.sep)) {
      const onPath = findInPath(configured);
      if (onPath) return { path: onPath, configured: true };
    }
    return { path: "", configured: true, invalidPath: configured };
  }

  const binName = process.platform === "win32" ? "alc.exe" : "alc";
  const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (ws) {
    const localBin = path.join(ws, "bin", binName);
    if (isExistingFile(localBin)) return { path: localBin, configured: false };
  }

  const globalBin = findInPath(binName);
  if (globalBin) return { path: globalBin, configured: false };

  return { path: "", configured: false };
}

function checkLspSupport(alcPath) {
  return new Promise((resolve) => {
    execFile(alcPath, ["--help"], { timeout: 3000 }, (err, stdout, stderr) => {
      const out = `${stdout || ""}\n${stderr || ""}`;
      if (err && !out.includes("--lsp")) {
        resolve({ ok: false, reason: err.message });
        return;
      }
      resolve({ ok: out.includes("--lsp"), reason: out.includes("--lsp") ? "" : "no --lsp flag" });
    });
  });
}

function setStatus(state, detail) {
  if (!statusBar) return;
  if (state === "ok") {
    statusBar.text = "$(check) AL";
    statusBar.backgroundColor = undefined;
    statusBar.tooltip = `ALCompiler: ${detail}\nClick to select another compiler`;
  } else if (state === "missing") {
    statusBar.text = "$(warning) AL: Select Compiler";
    statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    statusBar.tooltip = detail || "AL compiler not found. Click to select alc executable.";
  } else {
    statusBar.text = "$(error) AL: Error";
    statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
    statusBar.tooltip = detail || "AL Language Server failed to start. Click to select compiler.";
  }
  statusBar.show();
}

async function selectCompilerDialog() {
  const isWin = process.platform === "win32";
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: "Select alc executable",
    title: "Select Alternative Language compiler (alc)",
    filters: isWin ? { "AL Compiler": ["exe"], "All Files": ["*"] } : undefined,
  });
  if (!picked || picked.length === 0) return "";

  const chosen = picked[0].fsPath;
  await vscode.workspace
    .getConfiguration("al")
    .update("compilerPath", chosen, vscode.ConfigurationTarget.Global);
  return chosen;
}

async function promptForCompiler(message) {
  if (prompting) return;
  prompting = true;
  try {
    const pick = await vscode.window.showWarningMessage(
      message,
      "Select alc...",
      "Open Settings"
    );
    if (pick === "Select alc...") {
      await selectCompilerDialog();
    } else if (pick === "Open Settings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "al.compilerPath");
    }
  } finally {
    prompting = false;
  }
}

async function ensureCompiler() {
  const res = resolveCompiler();
  if (res.path) return res.path;

  const msg = res.invalidPath
    ? `Configured AL compiler not found: '${res.invalidPath}'.`
    : "ALCompiler (alc) not found in workspace bin/ or PATH. Select the alc executable.";
  setStatus("missing", msg);
  await promptForCompiler(msg);

  const retry = resolveCompiler();
  return retry.path || "";
}

function getTerminal() {
  if (!terminal || terminal.exitStatus !== undefined) {
    terminal = vscode.window.createTerminal("AL");
  }
  terminal.show(true);
  return terminal;
}

function quoteShell(s) {
  return `"${String(s).replace(/"/g, '\\"')}"`;
}

async function runAlcInTerminal(args) {
  const alc = await ensureCompiler();
  if (!alc) return;
  const term = getTerminal();
  term.sendText(`${quoteShell(alc)} ${args.map(quoteShell).join(" ")}`);
}

async function stopClientSafe() {
  if (startPromise) {
    try {
      await startPromise;
    } catch {
    }
  }
  const cur = client;
  client = undefined;
  if (!cur) return;
  if (cur.state === State.Running) {
    try {
      await cur.stop();
    } catch {
    }
  }
}

async function startClient() {
  if (startPromise) return startPromise;

  startPromise = (async () => {
    const res = resolveCompiler();
    if (!res.path) {
      const msg = res.invalidPath
        ? `Configured AL compiler not found: '${res.invalidPath}'.`
        : "ALCompiler (alc) not found. Select the alc executable to enable IntelliSense and diagnostics.";
      setStatus("missing", msg);
      promptForCompiler(msg);
      return;
    }

    const probe = await checkLspSupport(res.path);
    if (!probe.ok) {
      const msg = `Selected compiler '${res.path}' does not support '--lsp' (${probe.reason}). Rebuild alc or select a newer binary.`;
      setStatus("error", msg);
      promptForCompiler(msg);
      return;
    }

    const rootDir = getWorkspaceRoot();
    const serverOptions = {
      command: res.path,
      args: ["--lsp", rootDir],
      transport: TransportKind.stdio,
      options: { cwd: rootDir },
    };

    const clientOptions = {
      documentSelector: [{ scheme: "file", language: "al" }],
      outputChannel,
      errorHandler: {
        error: () => ({ action: ErrorAction.Shutdown }),
        closed: () => ({ action: CloseAction.DoNotRestart }),
      },
      synchronize: {
        fileEvents: [
          vscode.workspace.createFileSystemWatcher("**/*.alc"),
          vscode.workspace.createFileSystemWatcher("**/*.alp"),
        ],
      },
    };

    const nextClient = new LanguageClient("al", "Alternative Language", serverOptions, clientOptions);
    client = nextClient;
    try {
      await nextClient.start();
      if (client === nextClient) setStatus("ok", res.path);
    } catch (err) {
      if (client === nextClient) client = undefined;
      const errMsg = err?.message || String(err);
      setStatus("error", errMsg);
      promptForCompiler(`Failed to start AL Language Server (${res.path} --lsp): ${errMsg}`);
    }
  })();

  try {
    await startPromise;
  } finally {
    startPromise = null;
  }
}

async function restartClient() {
  await stopClientSafe();
  await startClient();
}

function activeAlpOrBuildArgs(extra) {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.fileName.endsWith(".alp")) {
    return [editor.document.fileName, ...extra];
  }
  return ["--build", ...extra];
}

function activate(context) {
  outputChannel = vscode.window.createOutputChannel("Alternative Language");
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "al.selectCompiler";
  context.subscriptions.push(outputChannel, statusBar);

  const alpWatcher = vscode.workspace.createFileSystemWatcher("**/*.alp");
  let restartTimer;
  const scheduleRestart = () => {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => restartClient(), 150);
  };
  context.subscriptions.push(
    alpWatcher,
    alpWatcher.onDidChange(scheduleRestart),
    alpWatcher.onDidCreate(scheduleRestart),
    alpWatcher.onDidDelete(scheduleRestart)
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("al.compilerPath") || e.affectsConfiguration("al.server.path")) {
        restartClient();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("al.selectCompiler", async () => {
      const chosen = await selectCompilerDialog();
      if (chosen) await restartClient();
    }),
    vscode.commands.registerCommand("al.restartServer", () => restartClient()),
    vscode.commands.registerCommand("al.buildProject", async () => {
      await vscode.workspace.saveAll(false);
      await runAlcInTerminal(activeAlpOrBuildArgs([]));
    }),
    vscode.commands.registerCommand("al.runProject", async () => {
      await vscode.workspace.saveAll(false);
      await runAlcInTerminal(activeAlpOrBuildArgs(["--run"]));
    }),
    vscode.commands.registerCommand("al.checkFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      await editor.document.save();
      await runAlcInTerminal([editor.document.fileName, "--check"]);
    }),
    vscode.commands.registerCommand("al.formatFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== "al") return;
      const alc = await ensureCompiler();
      if (!alc) return;
      await editor.document.save();
      execFile(alc, ["--fmt", "-w", editor.document.fileName], { cwd: getWorkspaceRoot() }, (err, _stdout, stderr) => {
        if (err) vscode.window.showErrorMessage(stderr || err.message);
      });
    }),
    vscode.commands.registerCommand("al.inspectLib", async (uri) => {
      const target = uri?.fsPath || vscode.window.activeTextEditor?.document.fileName;
      if (!target) return;
      const alc = await ensureCompiler();
      if (!alc) return;
      execFile(alc, ["--lib-info", target, "--no-color"], { cwd: getWorkspaceRoot() }, (err, stdout, stderr) => {
        outputChannel.clear();
        outputChannel.appendLine(stdout || stderr || (err ? err.message : ""));
        outputChannel.show(true);
      });
    })
  );

  startClient();
}

function deactivate() {
  return stopClientSafe();
}

module.exports = { activate, deactivate };
