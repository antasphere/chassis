export {
  PROJECTS_ID,
  projectGrantPredicate,
  projectRole,
  projectRoleExpression,
  type ProjectGrantOptions
} from './access.js';
export {
  bindWorkspaceProjects,
  isEmptyBindingReport,
  type BindOptions,
  type ProjectBindingCandidate,
  type ProjectBindingGuard,
  type ProjectBindingReason,
  type ProjectBindingRecorder,
  type ProjectBindingReport,
  type ProjectTeamsBinding
} from './binding.js';
export { ensureProject, type EnsureOutcome } from './ensure.js';
export { projectIdByRef } from './ref.js';
export {
  createToolProjects,
  resolveProjectTeams,
  type ProjectTeamsDeclaration,
  type ProjectTeamsGuard,
  type ToolProjects
} from './declaration.js';
