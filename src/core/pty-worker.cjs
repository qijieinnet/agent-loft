"use strict";

// 隔离运行单个 node-pty 实例的子进程。
// 用于规避 macOS 下 node-pty@1.1.0 的原生 FD 泄漏（pty_posix_spawn 漏关 low_fds[0] 与 slave，
// SetupExitCallback 漏关 kqueue）：每次终端或探测结束后子进程退出，由内核回收全部 FD。

let term = null;
let exited = false;
let shuttingDown = false;
let stdinBound = false;

function sendIpc(msg) {
  if (!process.connected) return;
  try {
    process.send(msg);
  } catch {
    // 父进程 IPC 已关闭
  }
}

function killPty(signal) {
  if (!term || exited) return;
  const sig = signal || "SIGHUP";
  // node-pty 以 setsid 启动子进程，pid 同时是进程组长；先向进程组发信号，避免子进程残留占住 PTY。
  if (typeof term.pid === "number" && term.pid > 0) {
    try {
      process.kill(-term.pid, sig);
      return;
    } catch {
      // 回退到按单个 pid 结束
    }
  }
  try {
    term.kill(sig);
  } catch {
    // 进程已退出
  }
}

function forceShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  killPty(signal);
  try {
    term?.destroy?.();
  } catch {
    // 忽略
  }
  if (!term || exited) {
    process.exit(0);
    return;
  }
  const timer = setTimeout(() => {
    killPty("SIGKILL");
    process.exit(0);
  }, 400);
  timer.unref();
}

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "spawn") {
    if (term || shuttingDown) return;
    try {
      const pty = require(msg.ptyRoot);
      const opts = msg.options && typeof msg.options === "object" ? msg.options : {};
      term = pty.spawn(msg.file, msg.args ?? [], opts);
      sendIpc({ type: "ready", pid: term.pid });

      term.onData((data) => {
        if (shuttingDown) return;
        try {
          process.stdout.write(data);
        } catch {
          // 父进程已关闭读端
        }
      });

      term.onExit(({ exitCode, signal }) => {
        exited = true;
        sendIpc({ type: "exit", exitCode: exitCode ?? 0, signal });
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          process.exit(0);
        };
        try {
          process.stdout.end(done);
          setTimeout(done, 100).unref();
        } catch {
          done();
        }
      });

      if (!stdinBound) {
        stdinBound = true;
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => {
          if (!term || exited) return;
          try {
            term.write(chunk);
          } catch {
            // 正在退出
          }
        });
        process.stdin.on("error", () => {});
        process.stdin.resume();
      }
    } catch (err) {
      sendIpc({ type: "error", message: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
    return;
  }

  if (msg.type === "resize") {
    if (!term || exited) return;
    try {
      term.resize(msg.cols, msg.rows);
    } catch {
      // 正在退出
    }
    return;
  }

  if (msg.type === "kill") {
    forceShutdown(msg.signal);
    return;
  }

  if (msg.type === "pause") {
    try {
      term?.pause?.();
    } catch {
      // 忽略
    }
    return;
  }

  if (msg.type === "resume") {
    try {
      term?.resume?.();
    } catch {
      // 忽略
    }
  }
});

process.stdout.on("error", () => {
  forceShutdown("SIGHUP");
});

process.on("disconnect", () => {
  forceShutdown("SIGHUP");
});

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => forceShutdown(sig));
}
