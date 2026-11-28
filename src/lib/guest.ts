/**
 * Guests may watch three titles; the fourth asks them to sign up (see `server/guests.mjs`, which
 * keeps the count). The page sends a device fingerprint with each check, so a guest is recognised
 * even after clearing the site's data or in a private window on the same device.
 */

import { account, accountStatus, call } from "./account";

const DEVICE_KEY = "catflix:device";

/** A random id kept on this device (cleared with the site's data; the fingerprint is not). */
function deviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return undefined;
  }
}

/** Traits of the device and browser that stay the same across private windows and cleared data. */
function traits() {
  const parts: (string | number)[] = [
    screen.width,
    screen.height,
    screen.colorDepth,
    window.devicePixelRatio,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    navigator.language,
    navigator.languages?.join(",") ?? "",
    navigator.platform,
    navigator.hardwareConcurrency ?? 0,
    (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 0,
    navigator.maxTouchPoints ?? 0,
  ];
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 220;
    canvas.height = 40;
    const context = canvas.getContext("2d");
    if (context) {
      context.textBaseline = "top";
      context.font = "16px 'Arial'";
      context.fillStyle = "#f60";
      context.fillRect(10, 5, 90, 20);
      context.fillStyle = "#069";
      context.fillText("Catflix ✓ 猫", 4, 12);
      parts.push(canvas.toDataURL());
    }
    const gl = document.createElement("canvas").getContext("webgl");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    if (gl && info) {
      parts.push(gl.getParameter(info.UNMASKED_VENDOR_WEBGL), gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
    }
  } catch {
    /* fewer traits */
  }
  return parts.join("|");
}

let fingerprintPromise: Promise<string | undefined> | null = null;
function fingerprint() {
  fingerprintPromise ??= (async () => {
    try {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(traits()));
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      return undefined;
    }
  })();
  return fingerprintPromise;
}

/** Wait until the server has said whether someone is signed in. */
async function settled() {
  for (let waited = 0; accountStatus() === "checking" && waited < 8000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * May this viewer start this title (`movie:42`, `tv:7`, `anime:…`)? Signed-in viewers always may.
 * When the server cannot be reached, playback is not blocked.
 */
export async function mayWatch(titleKey: string): Promise<boolean> {
  await settled();
  if (account()) return true;
  try {
    const response = await call("/guest/start", {
      method: "POST",
      body: JSON.stringify({ titleKey, device: deviceId(), fingerprint: await fingerprint() }),
    });
    if (!response.ok) return response.status !== 403;
    const payload = (await response.json()) as { allowed: boolean };
    return payload.allowed;
  } catch {
    return true;
  }
}
