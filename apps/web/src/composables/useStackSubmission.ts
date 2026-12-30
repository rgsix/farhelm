import { computed, onBeforeUnmount, ref, shallowRef } from "vue";
import { api, ApiError } from "../api/client";
import type { User } from "../api/types";
import { hasPermission, terminalStates } from "../model";
import {
  type StackRequest,
  type StackResponse,
  type ComposeTask,
  stackError,
} from "../docker-stacks";

type Attempt = StackRequest & { key: string };
export function useStackSubmission(
  user: () => User,
  accepted: () => void,
  refresh: () => void,
) {
  const submitting = ref(false),
    error = ref("");
  // This snapshot can include credentials. Never persist it to browser storage.
  const retry = shallowRef<Attempt>();
  const locked = computed(() => submitting.value || !!retry.value);
  const receipt = ref<
    Pick<StackResponse, "task_id" | "status" | "warnings"> & {
      title: string;
      deviceId: string;
    }
  >();
  const readFailed = ref(false);
  const canRead = computed(
    () =>
      !!receipt.value &&
      hasPermission(user(), "tasks.read", receipt.value.deviceId),
  );
  let disposed = false,
    timer = 0;
  async function readReceipt() {
    const current = receipt.value;
    if (disposed || !current || !canRead.value) return;
    readFailed.value = false;
    try {
      const task = await api.request<ComposeTask>(
        "/tasks/" + encodeURIComponent(current.task_id),
      );
      if (disposed || current !== receipt.value) return;
      current.status = task.status;
      if (terminalStates.has(task.status)) refresh();
      else timer = window.setTimeout(readReceipt, 2000);
    } catch {
      if (disposed || current !== receipt.value) return;
      readFailed.value = true;
      refresh();
    }
  }
  async function submit(attempt: Attempt) {
    if (
      disposed ||
      submitting.value ||
      !hasPermission(user(), "docker.manage", attempt.deviceId)
    )
      return;
    submitting.value = true;
    error.value = "";
    try {
      const result = await api.request<StackResponse>(attempt.path, {
        method: attempt.method,
        idempotencyKey: attempt.key,
        body: attempt.body,
      });
      if (disposed) return;
      window.clearTimeout(timer);
      retry.value = undefined;
      readFailed.value = false;
      receipt.value = {
        title: attempt.title,
        deviceId: attempt.deviceId,
        task_id: result.task_id,
        status: result.status,
        warnings: result.warnings,
      };
      accepted();
      refresh();
      if (!terminalStates.has(result.status) && canRead.value)
        void readReceipt();
    } catch (e) {
      if (disposed) return;
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        retry.value = undefined;
        error.value = stackError(e);
      } else retry.value = attempt;
    } finally {
      submitting.value = false;
    }
  }
  function run(request: StackRequest) {
    if (locked.value) return;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
    void submit({ ...request, key });
  }
  onBeforeUnmount(() => {
    disposed = true;
    window.clearTimeout(timer);
    retry.value = undefined;
  });
  return {
    run,
    submitting,
    error,
    retry,
    locked,
    receipt,
    canRead,
    readFailed,
    readReceipt,
    resubmit: () => {
      if (retry.value) void submit(retry.value);
    },
  };
}
