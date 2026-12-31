/**
 * A file that names Python packages to install: requirements and constraints files of any name,
 * the project and lock files of pip, Pipenv, Poetry, uv and conda. The REUSE lint's tools are the
 * only Python packages this repository uses, in scripts/reuse-requirements.*, and only in CI.
 */
export const PYTHON_MANIFEST =
  /(^|\/)([^/]*requirements[^/]*\.(txt|in)|[^/]*constraints[^/]*\.txt|[^/]*\.pip|pyproject\.toml|setup\.(py|cfg)|Pipfile(\.lock)?|poetry\.lock|uv\.lock|pylock[^/]*\.toml|environment\.ya?ml)$/i;
