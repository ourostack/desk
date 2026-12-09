import { defineActions } from "../lib/ouro-actions/ouro-actions.mts";
import { deskSearch, deskRecall, deskSkill, deskReady, deskContext } from "./desk-read.actions.mts";
import { taskFocus, deskStatus, deskDoctor, improvementNext, frictionRollup } from "./desk-session.actions.mts";

export default defineActions("desk", [deskSearch, deskRecall, deskSkill, deskReady, deskContext, deskStatus, deskDoctor, improvementNext, frictionRollup, taskFocus], { tool: "desk" });
