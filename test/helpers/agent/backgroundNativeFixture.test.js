const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const {
  executeBackgroundAction,
  runBackgroundHelper,
} = require("../../../src/helpers/agent/background-executor");

const FIXTURE_TITLE = "DhwaniFlow Same-Title Fixture";

function spawnWinFormsFixture(offsetX) {
  const psScript = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    `$form = New-Object System.Windows.Forms.Form`,
    `$form.Text = '${FIXTURE_TITLE}'`,
    `$form.Width = 320`,
    `$form.Height = 140`,
    `$form.StartPosition = 'Manual'`,
    `$form.Location = New-Object System.Drawing.Point(${offsetX}, 120)`,
    `$form.ShowInTaskbar = $false`,
    `$tb = New-Object System.Windows.Forms.TextBox`,
    `$tb.Name = 'FixtureInput'`,
    `$tb.Width = 260`,
    `$tb.Location = New-Object System.Drawing.Point(20, 20)`,
    `$form.Controls.Add($tb)`,
    `$form.Add_Shown({`,
    `  $h = "0x{0:X}" -f $form.Handle.ToInt64()`,
    `  [Console]::Out.WriteLine("HWND=$h")`,
    `  [Console]::Out.Flush()`,
    `})`,
    `[System.Windows.Forms.Application]::Run($form)`,
  ].join("; ");

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-Command", psScript],
    { windowsHide: false, stdio: ["ignore", "pipe", "pipe"] }
  );

  const hwndPromise = new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for WinForms fixture HWND (stdout=${buffer})`));
    }, 10000);

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const match = buffer.match(/HWND=(0x[0-9A-Fa-f]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture exited early with code ${code} (stdout=${buffer})`));
    });
  });

  return { child, hwndPromise };
}

async function getHostState() {
  const psScript = [
    "Add-Type -AssemblyName System.Windows.Forms",
    'Add-Type @"',
    "using System;",
    "using System.Runtime.InteropServices;",
    "public class HostProbe {",
    '  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }',
    '  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    "}",
    '"@',
    "$pt = New-Object HostProbe+POINT",
    "[void][HostProbe]::GetCursorPos([ref]$pt)",
    "$fg = [HostProbe]::GetForegroundWindow()",
    '$clip = ""',
    "try { $clip = [System.Windows.Forms.Clipboard]::GetText() } catch {}",
    '$clipB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$clip))',
    '@{ x = $pt.X; y = $pt.Y; fg = ("0x{0:X}" -f $fg.ToInt64()); clipboardB64 = $clipB64 } | ConvertTo-Json -Compress',
  ].join("\n");

  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-Command", psScript],
    { windowsHide: true, timeout: 8000 }
  );
  return JSON.parse(stdout.trim());
}

describe("background native WinForms fixture", () => {
  test(
    "types only into bound Window A hwnd when two same-title windows exist without disturbing cursor, focus, or clipboard",
    { skip: process.platform !== "win32" ? "Windows-only native fixture" : false },
    async () => {
      const winA = spawnWinFormsFixture(80);
      const winB = spawnWinFormsFixture(440);

      try {
        const hwndA = await winA.hwndPromise;
        const hwndB = await winB.hwndPromise;
        assert.notEqual(hwndA, hwndB);

        // Give Windows message pump a moment to settle after both windows appear.
        await new Promise((r) => setTimeout(r, 200));

        const beforeState = await getHostState();
        const typedText = "Isolated-Target-A-123";

        const typeRes = await executeBackgroundAction(
          { action: "type", text: typedText },
          {
            hwnd: hwndA,
            processName: "powershell",
            windowTitle: FIXTURE_TITLE,
            sensitiveContext: false,
            uiaUnavailable: false,
            elements: [],
          },
          { timeoutMs: 10000 }
        );

        assert.equal(typeRes.success, true, `Expected type to succeed, got: ${typeRes.error}`);
        assert.equal(typeRes.dispatched, true);
        assert.equal(typeRes.background, true);
        assert.equal(typeRes.hwnd.toLowerCase(), hwndA.toLowerCase());
        assert.equal(typeRes.readbackText, typedText);
        assert.equal(typeRes.readbackVerified, true);

        const afterState = await getHostState();
        assert.equal(afterState.x, beforeState.x, "Host cursor X must remain unchanged");
        assert.equal(afterState.y, beforeState.y, "Host cursor Y must remain unchanged");
        assert.equal(afterState.fg, beforeState.fg, "Host foreground window must remain unchanged");
        assert.equal(afterState.clipboardB64, beforeState.clipboardB64, "Host clipboard must remain unchanged");

        const readA = await runBackgroundHelper(
          { action: "readback", hwnd: hwndA, processName: "powershell" },
          { timeoutMs: 10000 }
        );
        const readB = await runBackgroundHelper(
          { action: "readback", hwnd: hwndB, processName: "powershell" },
          { timeoutMs: 10000 }
        );

        assert.equal(readA.success, true);
        assert.equal(
          readA.text,
          typedText,
          `Window A TextBox must contain typed text (typeMethod=${typeRes.method}, readMethod=${readA.method})`
        );
        assert.equal(readB.success, true);
        assert.equal(readB.text, "", "Window B TextBox must remain empty");
      } finally {
        try {
          winA.child.kill();
        } catch {}
        try {
          winB.child.kill();
        } catch {}
      }
    }
  );
});
