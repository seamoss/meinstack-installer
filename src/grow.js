// More space for projects. AWS grows the disk while it is in use; the machine then has to spread its files over it.
const USD_GB_MONTH = 0.08, MOST = 1000; // GB; the same limit as at setup

const growScript = (gb) => `set -euo pipefail
dev=$(findmnt -no SOURCE /data)
for try in $(seq 60); do
  [ "$(blockdev --getsize64 "$dev")" -ge ${gb * 2 ** 30} ] && break
  [ "$try" = 60 ] && { echo "AWS has made the disk bigger, but the machine does not see it yet. Run the same command again in a few minutes." >&2; exit 1; }
  sleep 3
done
/usr/lib/systemd/systemd-growfs /data
`;
const USED = "df -B1G --output=pcent,avail /data | tail -1";

/** want is what was typed, or undefined to only look. ask(question) gives true or false. */
export async function grow(cloud, box, { want, ask, say }) {
  const [{ state }, { size, changing }] = await Promise.all([cloud.machine(box.instance), cloud.volume(box.volume)]);
  const used = async () => { const [part, free] = (await cloud.run(box.instance, "disk space", USED, 30)).trim().split(/\s+/); return `${part} used, ${free} GB free`; };
  if (want === undefined) {
    say(`The disk for your projects is ${size} GB${state === "running" ? `: ${await used()}` : ""}.${size < MOST ? `\nTo make it bigger, say how big in GB, for example: meinstack grow ${Math.min(MOST, size + 100)}` : ""}`);
    return false;
  }
  const gb = /^\d{1,5}$/.test(want) ? Number(want) : 0;
  if (gb < size || gb > MOST) throw new Error(`Give the new size in GB, from ${size + 1} to ${MOST}. It is ${size} now, and a disk can't be made smaller.`);
  if (state !== "running") throw new Error(`The machine is ${state}. Run \`meinstack start\` first.`);
  if (gb > size) { // the same size finishes a run that was cut off
    if (changing) throw new Error("AWS is still finishing the last change, which can take hours. Try again later.");
    if (!(await ask(`Grow the disk from ${size} to ${gb} GB? It adds about $${((gb - size) * USD_GB_MONTH).toFixed(2)} a month, also while the machine is off,\nand it can never be made smaller again. Nothing stops. Go ahead? [y/N] `))) { say("Nothing was changed."); return false; }
    await cloud.growVolume(box.volume, gb);
  }
  say("Growing the disk. This takes a minute or two...");
  await cloud.run(box.instance, "use the new space", growScript(gb), 240);
  say(`Done. The disk is ${gb} GB: ${await used()}.`);
  return true;
}
