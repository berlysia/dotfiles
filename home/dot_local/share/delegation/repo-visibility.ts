/**
 * Variables that would make `git -C <cwd>` act on some other repository.
 * launch.ts removes them before it inspects a working tree.
 */
export const GIT_REPO_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
];
