import "server-only";
import path from "node:path";
import { readJson, writeJson } from "@/lib/jsonfile";
import { serializer, shared } from "@/lib/shared";

/**
 * A destination "device" is an rclone SMB remote plus friendly metadata. The
 * remote itself (host + credentials) lives in the engine's rclone config; here we
 * only track how the app should present and default it.
 */
export interface Device {
  id: string;
  name: string; // friendly, e.g. "Office NAS"
  remote: string; // rclone remote name, e.g. "nas"
  host: string; // for display, e.g. "192.168.1.20"
  share: string; // SMB share, e.g. "Storage"
  basePath: string; // default sub-path under the share, e.g. "RealEstate-2026"
  reserveGiB: number; // keep this much free; the transfer guard respects it
  note?: string;
}

const DATA_DIR = path.join(process.cwd(), "data");
const FILE = path.join(DATA_DIR, "devices.json");

// Adding and removing read the list, change it and write it back, one at a time.
// Taken last, after any other lock, and never held while waiting for the engine.
const serializeList = serializer("devices");
/** Remote names being set up right now, which the engine may not list yet. */
const settingUp = shared<Set<string>>("devices.settingUp", () => new Set());

export async function listDevices(): Promise<Device[]> {
  return readJson<Device[]>(FILE, []);
}

export async function getDevice(id: string): Promise<Device | undefined> {
  return (await listDevices()).find((d) => d.id === id);
}

export async function saveDevices(devices: Device[]): Promise<void> {
  await writeJson(FILE, devices);
}

export async function upsertDevice(device: Device): Promise<Device[]> {
  const devices = await listDevices();
  const i = devices.findIndex((d) => d.id === device.id);
  if (i >= 0) devices[i] = device;
  else devices.push(device);
  await saveDevices(devices);
  return devices;
}

export class DeviceError extends Error {}
/** The device can't be removed while something still depends on it. */
export class DeviceInUse extends DeviceError {}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "device"
  );
}

export interface NewDeviceInput {
  name: string;
  host: string;
  share: string;
  basePath?: string;
  reserveGiB?: number;
  username: string;
  password: string;
  note?: string;
}

/**
 * Register a destination device: create its rclone SMB remote on the engine
 * (password obscured), verify the credentials reach the share, then save it.
 * The engine and rclone are imported lazily so this module stays usable in
 * contexts that don't touch the engine.
 */
export async function addDevice(input: NewDeviceInput): Promise<Device> {
  const { rc, DROPBOX_FS } = await import("@/lib/rcd");
  const name = input.name?.trim();
  if (!name) throw new DeviceError("name is required");
  if (!input.host?.trim()) throw new DeviceError("host is required");
  if (!input.share?.trim()) throw new DeviceError("share is required");
  if (!input.username?.trim() || !input.password) throw new DeviceError("SMB username and password are required");

  // The engine's own list counts too: a removed device leaves its remote there. Using
  // that name again would overwrite it, and delete it if the check below fails.
  const { remotes } = await rc.listRemotes();
  const reserved = new Set([DROPBOX_FS.slice(0, -1), "db", "qnap", ...(remotes ?? []), ...(await listDevices()).map((d) => d.remote)]);
  let remote = slug(name);
  let n = 1;
  while (reserved.has(remote) || settingUp.has(remote)) remote = `${slug(name)}-${++n}`;
  settingUp.add(remote);
  try {
    return await setUp(remote, name, input);
  } finally {
    settingUp.delete(remote);
  }
}

/** Create the remote, check it, and put the device on the list. */
async function setUp(remote: string, name: string, input: NewDeviceInput): Promise<Device> {
  const { rc } = await import("@/lib/rcd");
  // Create the SMB remote on the engine (rclone obscures the password).
  await rc.configCreate(remote, "smb", {
    host: input.host.trim(),
    user: input.username.trim(),
    pass: input.password,
  });

  // Verify the credentials by actually WRITING to the share, then cleaning up.
  // A read/df check is not enough: many SMB servers answer disk-free for guests,
  // so wrong creds would pass. A mkdir requires real write auth — which is also
  // exactly what a transfer needs.
  const shareFs = `${remote}:${input.share.trim()}`;
  const marker = ".ferry-write-check";
  try {
    await rc.mkdir(shareFs, marker);
    await rc.rmdir(shareFs, marker).catch(() => {});
  } catch (e) {
    await rc.configDelete(remote).catch(() => {});
    throw new DeviceError(
      `Could not write to ${input.host}/${input.share} with those credentials — check the username, password, and that the share allows writing. (${e instanceof Error ? e.message : String(e)})`,
    );
  }

  return serializeList(async () => {
    // Read again: devices may have come or gone while the share was being checked.
    const devices = await listDevices();
    const ids = new Set(devices.map((d) => d.id));
    const base = slug(name);
    let id = base;
    let k = 1;
    while (ids.has(id)) id = `${base}-${++k}`;

    const device: Device = {
      id,
      name,
      remote,
      host: input.host.trim(),
      share: input.share.trim(),
      basePath: (input.basePath ?? "").trim(),
      reserveGiB: Number.isFinite(input.reserveGiB) ? Number(input.reserveGiB) : 100,
      note: input.note?.trim() || undefined,
    };
    await saveDevices([...devices, device]);
    return device;
  });
}

/**
 * Take a device off the list. No files are touched. Refused while Autopilot archives
 * to it or a transfer to it is open. Both locks are held until it is saved, so neither
 * can change in between; Autopilot's comes first, as when it starts a transfer.
 */
export async function removeDevice(id: string): Promise<boolean> {
  const [{ getPolicy, serialize }, { withOpenJobs }] = await Promise.all([import("@/lib/autopilot/store"), import("@/lib/jobs")]);
  return serialize(() =>
    withOpenJobs(id, async (open) => {
      const devices = await listDevices();
      const device = devices.find((d) => d.id === id);
      if (!device) return false;
      if ((await getPolicy()).archiveDeviceId === id) {
        throw new DeviceInUse(`${device.name} is Autopilot's archive device. Choose another one under Rules on the Autopilot page first.`);
      }
      if (open.length) {
        const which = open.length === 1 ? `The transfer of ${open[0].destName} to ${device.name} is` : `${open.length} transfers to ${device.name} are`;
        throw new DeviceInUse(`${which} still running or waiting. Let ${open.length === 1 ? "it" : "them"} finish, or stop ${open.length === 1 ? "it" : "them"} first.`);
      }
      // From the list as it is now: a device may have been added since it was read.
      await serializeList(async () => saveDevices((await listDevices()).filter((d) => d.id !== id)));
      // Note: the rclone remote is intentionally left in place (cheap, and avoids
      // deleting a remote another device or the CLI tooling might share).
      return true;
    }),
  );
}
