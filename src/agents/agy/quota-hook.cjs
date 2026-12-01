// Antigravity pipes its status line JSON to stdin. Persist only the quota fields.
const fs = require("node:fs");
const { quota, plan_tier } = JSON.parse(fs.readFileSync(0, "utf8"));
if (quota && Object.keys(quota).length) {
  const dest = process.env.LOFT_QUOTA_RESULT;
  const tmp = dest + "." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ quota, plan_tier }), { mode: 0o600 });
  fs.renameSync(tmp, dest);
}
