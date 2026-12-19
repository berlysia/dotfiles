// Pure helpers: where a folder is, as the URIs VS Code understands.

// Everything but unreserved characters, so the URI survives PowerShell and code.cmd.
function encodeSegment(s) {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

// "/a b/c" -> "/a%20b/c"; "C:\\a b" -> "/C:/a%20b".
export function uriPath(folder) {
  const slashed = folder.replace(/\\/g, "/");
  const drive = slashed.match(/^([A-Za-z]):(\/.*)?$/);
  if (drive)
    return `/${drive[1]}:${(drive[2] ?? "/").split("/").map(encodeSegment).join("/")}`;
  return slashed.split("/").map(encodeSegment).join("/");
}

// Herdr's JS has no TextEncoder: encodeURIComponent gives the UTF-8 bytes.
function utf8Hex(s) {
  return encodeURIComponent(s).replace(
    /%([0-9A-F]{2})|([\s\S])/g,
    (_, hex, c) =>
      (hex ?? c.charCodeAt(0).toString(16).padStart(2, "0")).toLowerCase(),
  );
}

// VS Code lowercases URI authorities, so a Host with capitals only survives hex-encoded.
export function sshAuthority(host) {
  if (/^[a-z0-9._@-]+$/.test(host)) return `ssh-remote+${host}`;
  return `ssh-remote+${utf8Hex(JSON.stringify({ hostName: host }))}`;
}

// VS Code Remote - WSL authority: distro name preserves its registered casing (e.g. "Ubuntu").
export function wslAuthority(distro) {
  return `wsl+${encodeSegment(distro)}`;
}

function useWslAuthority(folder, options) {
  return Boolean(options?.wsl) && !/^[A-Za-z]:([\\/]|$)/.test(folder);
}

// host: null for a folder on this computer (or built-in WSL when options.wsl is set).
export function folderUri(folder, host, options) {
  if (host) return `vscode-remote://${sshAuthority(host)}${uriPath(folder)}`;
  if (useWslAuthority(folder, options))
    return `vscode-remote://${wslAuthority(options.wsl)}${uriPath(folder)}`;
  return `file://${uriPath(folder)}`;
}

// The same place as a link the OS hands to VS Code, for when `code` isn't on PATH.
export function protocolUrl(folder, host, options) {
  if (host)
    return `vscode://vscode-remote/${sshAuthority(host)}${uriPath(folder)}`;
  if (useWslAuthority(folder, options))
    return `vscode://vscode-remote/${wslAuthority(options.wsl)}${uriPath(folder)}`;
  return `vscode://file${uriPath(folder)}`;
}

// What ssh should be given for a machine, from `hc machine ls` and hosts.json.
// Returns a host, or null when the machine has none VS Code could use.
export function resolveHost(name, machines, overrides) {
  if (overrides?.[name]) return overrides[name];
  const m = machines.find((x) => x.name === name);
  if (!m || m.via || !m.target || /\s/.test(m.target)) return null;
  return m.target;
}
