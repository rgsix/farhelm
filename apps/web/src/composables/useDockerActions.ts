import { computed, onBeforeUnmount, ref, type ComputedRef } from "vue";
import { api, ApiError } from "../api/client";
import type { CommandResponse } from "../api/types";
import { terminalStates } from "../model";
import {
  containerPath,
  dockerError,
  dockerOperations,
  dockerOutcome,
  type Container,
  type DockerOperation,
  type DockerTask,
} from "../docker";

interface Attempt {
  id: string;
  name: string;
  operation: DockerOperation;
  force: boolean;
  key: string;
}

function restore(key: string): Attempt | undefined {
  try {
    const a = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      a &&
      typeof a.id === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(a.id) &&
      typeof a.name === "string" &&
      typeof a.operation === "string" &&
      Object.hasOwn(dockerOperations, a.operation) &&
      typeof a.force === "boolean" &&
      typeof a.key === "string" &&
      /^[a-f0-9]{32}$/.test(a.key)
    )
      return a;
  } catch {
    // Storage can be disabled by the browser.
  }
}

export function useDockerActions(
  base: string,
  userId: string,
  canManage: ComputedRef<boolean>,
  canReadTask: ComputedRef<boolean>,
  refresh: () => void,
) {
  const storageKey = "farhelm.docker." + JSON.stringify([userId, base]);
  const retry = ref(restore(storageKey));
  const pending = ref(false);
  const message = ref("");
  const title = ref("");
  const taskId = ref("");
  const warning = ref(false);
  const readFailed = ref(false);
  const locked = computed(
    () => pending.value || !!retry.value || readFailed.value,
  );
  let disposed = false;
  let timer = 0;

  function remember(a?: Attempt) {
    retry.value = a;
    try {
      if (a) sessionStorage.setItem(storageKey, JSON.stringify(a));
      else sessionStorage.removeItem(storageKey);
    } catch {
      // In-memory retry still uses the same request.
    }
  }

  async function readReceipt() {
    if (disposed || !canReadTask.value) {
      pending.value = false;
      return;
    }
    pending.value = true;
    readFailed.value = false;
    try {
      const task = await api.request<DockerTask>(
        "/tasks/" + encodeURIComponent(taskId.value),
      );
      if (disposed) return;
      message.value = dockerOutcome(task);
      warning.value =
        terminalStates.has(task.status) && task.status !== "SUCCEEDED";
      if (terminalStates.has(task.status)) {
        pending.value = false;
        refresh();
      } else timer = window.setTimeout(readReceipt, 1500);
    } catch {
      if (disposed) return;
      pending.value = false;
      warning.value = readFailed.value = true;
      message.value = "未能读取任务回执，请先核对结果。";
      refresh();
    }
  }

  async function submit(a: Attempt) {
    if (!canManage.value || pending.value || disposed) return;
    window.clearTimeout(timer);
    pending.value = true;
    title.value =
      (a.force ? "强制" : "") +
      dockerOperations[a.operation] +
      "容器 · " +
      a.name;
    message.value = "提交中…";
    taskId.value = "";
    warning.value = false;
    remember(a);
    try {
      const response = await api.request<CommandResponse>(
        containerPath(base, a.id) + "/actions",
        {
          method: "POST",
          idempotencyKey: a.key,
          body: {
            v: 1,
            operation: a.operation,
            ...(a.operation === "remove" ? { force: a.force } : {}),
          },
        },
      );
      if (disposed) return;
      remember();
      taskId.value = response.task_id;
      message.value = dockerOutcome({ status: response.status, result: null });
      if (canReadTask.value) void readReceipt();
      else {
        // The write permission does not grant access to task history.
        if (!terminalStates.has(response.status))
          message.value = "已提交，无权读取任务回执，请核对容器状态。";
        warning.value =
          response.status === "UNKNOWN" || response.status === "FAILED";
        timer = window.setTimeout(() => {
          pending.value = false;
          refresh();
          // Slow stops may use the full 30-second Engine timeout.
          if (!terminalStates.has(response.status))
            timer = window.setTimeout(refresh, 30000);
        }, 2000);
      }
    } catch (error) {
      if (disposed) return;
      pending.value = false;
      warning.value = true;
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        remember();
        message.value = dockerError(error);
      } else message.value = "";
    }
  }
  function run(row: Container, operation: DockerOperation, force = false) {
    if (locked.value) return;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
    void submit({ id: row.id, name: row.name, operation, force, key });
  }
  onBeforeUnmount(() => {
    disposed = true;
    window.clearTimeout(timer);
  });
  return {
    run,
    retry,
    submit,
    locked,
    pending,
    message,
    warning,
    title,
    taskId,
    readFailed,
    readReceipt,
  };
}
