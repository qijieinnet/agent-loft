// Antigravity pipes its status line JSON to stdin. Persist only the quota fields.
const fs = require("node:fs");
const { quota, plan_tier } = JSON.parse(fs.readFileSync(0, "utf8"));
if (quota && Object.keys(quota).length) {
  const dest = process.env.LOFT_QUOTA_RESULT;
  if (!dest) process.exit(0);
  const tmp = dest + "." + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ quota, plan_tier }), { mode: 0o600 });
    fs.renameSync(tmp, dest);
  } catch (err) {
    if (err && err.code === "ENOENT") process.exit(0);
    throw err;
  }
}
