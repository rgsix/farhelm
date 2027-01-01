import type { Task } from "./api/types";
import { diskBytes as formatBytes } from "./disk";
import { composeTitle } from "./docker-stacks";
import { fileTaskLabel } from "./files";
import { dockerTitle } from "./docker";
import { actionLabels } from "./services";

export function taskTitle(task: Task) {
  if ("sha256" in task)
    return fileTaskLabel(task.action) + " · " + formatBytes(task.size);
  switch (task.action) {
    case "docker.compose":
      return composeTitle(task);
    case "docker.container":
      return dockerTitle(task);
    case "service.control":
      return actionLabels[task.operation] + " · " + task.unit;
    case "process.signal":
      return (
        (task.signal === "Term" ? "请求结束" : "强制结束") +
        " · PID " +
        task.pid
      );
    case "exec":
      return task.argv.join(" ");
  }
}
