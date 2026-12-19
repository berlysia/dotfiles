// Opens the focused terminal's folder in this computer's VS Code. A folder on
// another machine opens through the Remote - SSH extension, and a folder on
// Windows built-in WSL opens through the Remote - WSL extension.
//
// Run it with `mod.open {name: "open-vscode"}`: from a key, or a button of yours.
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  props,
  readTextFile,
  settings,
  spaces,
  theme,
  window as appWindow,
} from "herdr";
import { folderUri, protocolUrl, resolveHost } from "./uri.js";

// A single-quoted PowerShell string.
const ps = (s) => `'${s.replaceAll("'", "''")}'`;

async function runPowerShell(script, wsl) {
  const candidates = wsl
    ? [
        "powershell.exe",
        "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
        "powershell",
      ]
    : ["powershell", "powershell.exe"];
  let lastError = null;
  for (const bin of candidates) {
    try {
      return await exec(bin, ["-NoProfile", "-Command", script]);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError ?? new Error("Could not start PowerShell");
}

async function launch(folder, host, wsl) {
  const uri = folderUri(folder, host, { wsl });
  const url = protocolUrl(folder, host, { wsl });
  if (appWindow()?.platform === "windows") {
    const script = `if (Get-Command code -ErrorAction SilentlyContinue) { & code --folder-uri ${ps(uri)} } else { Start-Process ${ps(url)} }`;
    const r = await runPowerShell(script, wsl);
    if (r.code !== 0)
      throw new Error(r.stderr.trim() || `VS Code exited with ${r.code}`);
    return;
  }
  const r = await exec("code", ["--folder-uri", uri]).catch(() => null);
  if (r?.code === 0) return;
  const opener = appWindow()?.platform === "macos" ? "open" : "xdg-open";
  const o = await exec(opener, [url]);
  if (o.code !== 0)
    throw new Error(o.stderr.trim() || `${opener} exited with ${o.code}`);
}

async function hostOf(machine) {
  const raw = await readTextFile(
    `${appHome()}/mods/open-vscode/hosts.json`,
  ).catch(() => null);
  const overrides = raw ? JSON.parse(raw) : {};
  const r = await hc(["machine", "ls", "--json"]);
  const host = resolveHost(
    machine,
    JSON.parse(r.stdout).machines ?? [],
    overrides,
  );
  if (!host)
    throw new Error(
      `No ssh host for "${machine}". Add it to mods/open-vscode/hosts.json: {"${machine}": "<Host in your ssh config>"}`,
    );
  return host;
}

export default class OpenVscode extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    const f = focused();
    const space =
      spaces().find((s) => s.id === f?.space) ?? spaces().find((s) => s.active);
    this.folder = f?.cwd || space?.folder || "";
    this.machine = space?.machine ?? null;
    const wslSetting = settings()?.wsl;
    this.wsl =
      appWindow()?.platform === "windows" &&
      typeof wslSetting === "string" &&
      wslSetting
        ? wslSetting
        : null;
    this.error = this.folder ? null : "This space has no folder yet.";
    if (this.error || checking()) return;
    cx.spawn(async (cx) => {
      try {
        await launch(
          this.folder,
          this.machine ? await hostOf(this.machine) : null,
          this.wsl,
        );
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = e?.message ?? String(e);
        cx.notify();
      }
    });
  }

  render() {
    const t = theme();
    const prefix = this.machine
      ? `${this.machine}:`
      : this.wsl
        ? `${this.wsl}:`
        : "";
    return v_flex()
      .id("open-vscode")
      .track_focus(this.handle)
      .size_full()
      .p(16)
      .gap(6)
      .justify_center()
      .bg(t.popover)
      .text_size(13)
      .child(
        div()
          .text_color(this.error ? t.blocked : t.foreground)
          .font_semibold()
          .child(this.error ? "Could not open VS Code" : "Opening in VS Code…"),
      )
      .child(
        div()
          .text_size(12)
          .text_color(t.muted)
          .child(this.error ?? `${prefix}${this.folder}`),
      );
  }
}
