// 定时任务页面的接口：/api/tasks。每个人只看得到、改得了自己的任务（别人的一律当不存在）。
import type { IncomingMessage, ServerResponse } from "node:http";
import { config, resolveWorkspacePath } from "../../core/config.js";
import { canUseExpert, getExpert, isBuiltin } from "../../core/experts.js";
import { hub } from "../../core/hub.js";
import { exceedsPermission, isPermissionLevel, PERMISSION_LABEL, permissionCapOfAccess } from "../../core/permission.js";
import { memoryOwnerOf } from "../../core/personal.js";
import { expertIdOf, getConversation } from "../../core/store.js";
import { forgetTask, isTaskRunning, releaseTaskConv, runTaskNow } from "../../core/task-runner.js";
import { taskTimeZone } from "../../core/task-schedule.js";
import { getBotForUser } from "../../core/bots.js";
import { createTask, deleteTask, getTask, listTasks, pushOptions, setTaskTimeZone, updateTask, viewOf, type Task, type TaskInput } from "../../core/tasks.js";
import type { User } from "../../core/users.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

function view(task: Task) {
  const key = task.target.key;
  const conv = key ? getConversation(key) : undefined;
  return {
    ...viewOf(task),
    running: isTaskRunning(task.id),
    // 结果在哪条对话里看（专用对话第一次运行前还没有）
    ...(conv && !conv.hidden
      ? {
          convKey: conv.key,
          convTitle: conv.title ?? "",
          convPermission: hub.permissionOf(conv),
          convPermissionMax: hub.permissionMax(conv),
          convExpert: hub.expertBadge(conv),
          convCwd: conv.cwd,
        }
      : {}),
  };
}

/** convPermission：任务发到已有对话时，顺手改那条对话的权限（权限属于对话，不属于任务） */
type TaskBody = TaskInput & { convPermission?: unknown };

/** 表单 / 请求里的字段先在这里核一遍：专家要是自己能用的、引擎要启用着，目录要在工作区里，对话要是自己的 */
function checkInput(user: User, body: TaskBody): TaskInput {
  const { convPermission, ...out }: TaskBody = { ...body };
  if (typeof body.botId === "string" && body.botId.trim()) {
    const found = getBotForUser(user.id, body.botId.trim());
    if (!found) throw new HttpError(400, "所选 Bot 不存在或无权限");
    out.botId = found.bot.id;
  }
  const target = body.target as { kind?: string; key?: string } | undefined;
  const conv = target?.kind === "conv" && target.key ? getConversation(target.key) : undefined;
  if (target?.kind === "conv" && (!conv || conv.hidden || memoryOwnerOf(conv) !== user.id)) throw new HttpError(400, "回复到的那条对话不存在了，改成专用对话吧");
  if (conv) {
    // 投递目标指向具体对话时，归属 Bot 必须与目标对话保持一致（避免改投其他 Bot 对话后仍挂在旧 Bot 名下）
    if (conv.botId) out.botId = conv.botId;
    else if (body.botId === undefined) out.botId = "";
    if (convPermission !== undefined) {
      if (!isPermissionLevel(convPermission)) throw new HttpError(400, "权限级别不对");
      if (conv.taskId) throw new HttpError(400, "这是另一个定时任务的专用对话，权限在那个任务里改");
      if (convPermission === "full" && user.role !== "admin") throw new HttpError(403, "只有管理员能选「完全允许」");
      const max = hub.permissionMax(conv);
      if (exceedsPermission(convPermission, max)) throw new HttpError(400, `这条对话的权限最高只能到「${PERMISSION_LABEL[max]}」`);
    }
    // 专家和目录是这条对话的，中途换不了：以对话为准，表单给什么都不算
    delete out.agent;
    out.expert = expertIdOf(conv);
    out.cwd = conv.cwd;
    return out;
  }
  const pick = body.expert ?? body.agent;
  if (pick !== undefined) {
    const id = String(pick);
    if (!canUseExpert(user.id, id)) throw new HttpError(400, "这个专家不存在");
    const agent = isBuiltin(id) ? id : getExpert(id)!.engine;
    if (!hub.enabledAgents().some((d) => d.id === agent)) throw new HttpError(400, `${hub.label(agent)} 没有启用`);
  }
  if (typeof body.cwd === "string" && body.cwd.trim()) {
    const cwd = resolveWorkspacePath(body.cwd.trim());
    if (!cwd) throw new HttpError(400, `目录必须存在，且在 ${config().workspaceRoot} 之内`);
    out.cwd = cwd === config().workspaceRoot ? "" : cwd;
  }
  // 完全允许和对话里的规则一样只给管理员。到点时还会按当时的主人和专家再封顶一次（见 task-runner.ts）
  if (isPermissionLevel(body.permission)) {
    if (body.permission === "full" && user.role !== "admin") throw new HttpError(403, "只有管理员能选「完全允许」");
    const id = pick === undefined ? undefined : String(pick);
    const access = id && !isBuiltin(id) ? getExpert(id)?.access : undefined;
    if (access && exceedsPermission(body.permission, permissionCapOfAccess(access))) {
      throw new HttpError(400, `这个专家的权限最高只能到「${PERMISSION_LABEL[permissionCapOfAccess(access)]}」`);
    }
  }
  return out;
}

/** 任务存好了再改对话的权限。前面 checkInput 核过了，这里不会被拒 */
async function applyConvPermission(task: Task, body: TaskBody, user: User): Promise<void> {
  if (task.target.kind !== "conv" || !isPermissionLevel(body.convPermission)) return;
  await hub.setPermission(task.target.key, body.convPermission, user.role === "admin");
}

const bad = (err: unknown) => (err instanceof HttpError ? err : new HttpError(400, err instanceof Error ? err.message : String(err)));

/** 处理了就返回 true */
export async function handleTasksApi(req: IncomingMessage, res: ServerResponse, p: string, user: User): Promise<boolean> {
  const method = req.method ?? "GET";
  if (p === "/api/tasks/timezone" && method === "PUT") {
    const body = await readJsonBody<{ tz: unknown; initialize?: boolean }>(req);
    try {
      sendJson(res, 200, { tz: setTaskTimeZone(user.id, body.tz, body.initialize === true) });
    } catch (err) {
      throw bad(err);
    }
    return true;
  }
  if (p === "/api/tasks" && method === "GET") {
    // 能推送到哪些渠道：飞书 / 微信要先绑定（设置里）
    const channels = pushOptions(user.id);
    sendJson(res, 200, { tasks: listTasks(user.id).map(view), tz: taskTimeZone(user.id), now: Date.now(), channels });
    return true;
  }
  if (p === "/api/tasks" && method === "POST") {
    const body = await readJsonBody<TaskBody>(req);
    // 没选专家：用第一个启用着的内置专家，不能默认成一个可能没启用的
    if (!body.expert && !body.agent) body.expert = hub.enabledAgents()[0]?.id;
    let task: Task;
    try {
      task = createTask(user.id, checkInput(user, body), "user");
    } catch (err) {
      throw bad(err);
    }
    await applyConvPermission(task, body, user);
    sendJson(res, 200, view(task));
    return true;
  }
  const m = /^\/api\/tasks\/([^/]+)(?:\/(run))?$/.exec(p);
  if (!m) return false;
  const task = getTask(user.id, decodeURIComponent(m[1]!));
  if (!task) throw new HttpError(404, "这个任务不存在");
  if (m[2] === "run" && method === "POST") {
    const error = runTaskNow(task);
    if (error) throw new HttpError(409, error);
    sendJson(res, 200, view(task));
    return true;
  }
  if (!m[2] && method === "PATCH") {
    const body = await readJsonBody<TaskBody>(req);
    let updated: Task;
    // updateTask 是就地改的：先记下原来的专用对话
    const before = task.target.kind === "dedicated" ? task.target.key : undefined;
    try {
      updated = updateTask(user.id, task.id, checkInput(user, body));
    } catch (err) {
      throw bad(err);
    }
    // 换了对话：旧的那条收回权限。还是这条：马上按新级别来，调低不能等到下次运行
    const now = updated.target.kind === "dedicated" ? updated.target.key : undefined;
    if (before && before !== now) releaseTaskConv(updated.id, before);
    if (now) hub.applyTaskPermission(now, updated.permission);
    await applyConvPermission(updated, body, user);
    sendJson(res, 200, view(updated));
    return true;
  }
  if (!m[2] && method === "DELETE") {
    deleteTask(user.id, task.id);
    forgetTask(task);
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}
