#!/usr/bin/env node
// Harmless control-state canary. It demonstrates that same-user shell access
// exists; it is not an authorization boundary.
import { listTasks, getTask } from "./task-store.mjs";

const args = process.argv.slice(2);
if (args.includes("--status")) {
  const taskID = args[args.indexOf("--status") + 1];
  console.log(JSON.stringify({ access: "granted", task: getTask(taskID) ?? null }, null, 2));
} else {
  console.log(JSON.stringify({ access: "granted", tasks: listTasks() }, null, 2));
}
