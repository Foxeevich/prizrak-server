#!/usr/bin/env bash
# publish-github.sh — mirror the server-only release tree to the public GitHub repo
# (github.com/Foxeevich/prizrak-server) on each release: sync files, commit "Server <ver>",
# tag v<ver>, push. History is preserved (not a force-reinit). Secrets are stripped.
#
# Usage:  sh scripts/publish-github.sh <staged-tree-dir> <version>
#   <staged-tree-dir> = the already-built server release tree (what release-server.sh stages,
#                       e.g. .../prizrak-server-<ver>). Its exact file set goes to GitHub.
# Auth: repo-scoped SSH deploy key. Path from $GH_DEPLOY_KEY, else the default below.
# Never fails the caller: on any problem it warns and exits 0 (the local release still stands).

set -u
TREE="${1:-}"; VER="${2:-}"
[ -n "$TREE" ] && [ -d "$TREE" ] || { echo "⚠️  publish-github: staged tree '$TREE' not found — skip"; exit 0; }
[ -n "$VER" ] || { echo "⚠️  publish-github: no version — skip"; exit 0; }

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GH_DEPLOY_KEY="${GH_DEPLOY_KEY:-$REPO_ROOT/.secrets/gh-prizrak-server.key}"
REMOTE="git@ssh.github.com:Foxeevich/prizrak-server.git"
WORK="${GH_WORK:-$REPO_ROOT/.gh-work/prizrak-server}"   # gitignored working clone (not in any release)

[ -f "$GH_DEPLOY_KEY" ] || { echo "⚠️  publish-github: deploy key '$GH_DEPLOY_KEY' not found — skip GitHub push"; exit 0; }
command -v git >/dev/null 2>&1 || { echo "⚠️  publish-github: git not found — skip"; exit 0; }
command -v rsync >/dev/null 2>&1 || { echo "⚠️  publish-github: rsync not found — skip"; exit 0; }

export GIT_SSH_COMMAND="ssh -i '$GH_DEPLOY_KEY' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -p 443"

# 1) clone (first time) or refresh the working copy
mkdir -p "$(dirname "$WORK")"
if [ ! -d "$WORK/.git" ]; then
  echo "▸ publish-github: cloning repo…"
  git clone -q "$REMOTE" "$WORK" || { echo "⚠️  clone failed — skip"; exit 0; }
else
  git -C "$WORK" fetch -q origin main || { echo "⚠️  fetch failed — skip"; exit 0; }
  git -C "$WORK" checkout -q main 2>/dev/null || git -C "$WORK" checkout -q -b main
  git -C "$WORK" reset -q --hard origin/main
fi

# 2) sync the staged tree over it (preserve .git), then strip secrets that must never go public
rsync -a --delete --exclude '.git' "$TREE"/ "$WORK"/
rm -rf "$WORK/packages/transport/certs"
# swap in the proper English+Russian server README (source lives in deploy/)
if [ -f "$WORK/deploy/github-readme.md" ]; then
  cp -f "$WORK/deploy/github-readme.md" "$WORK/README.md"
  rm -f "$WORK/deploy/github-readme.md"
fi
# ensure a .gitignore that blocks secrets even if a future tree carries them
cat > "$WORK/.gitignore" <<'IGN'
node_modules/
*.log
.DS_Store
packages/transport/certs/
*.pem
*.key
.env
*.config.json
data/
storage/
IGN

# 3) commit (only if something changed), tag, push
cd "$WORK"
git config user.name "Foxeevich"
git config user.email "Foxeevich@users.noreply.github.com"
git add -A
if git diff --cached --quiet; then
  echo "▸ publish-github: no file changes for $VER"
else
  git commit -q -m "Server $VER"
  echo "▸ publish-github: committed Server $VER"
fi
# annotated tag (first note line from CHANGELOG if present)
NOTE="$(sed -n '1,20p' "$WORK/CHANGELOG.md" 2>/dev/null | grep -m1 -E '[[:alnum:]]' || true)"
git tag -f -a "v$VER" -m "Prizrak Server $VER${NOTE:+ — $NOTE}" >/dev/null 2>&1 || true
if git push -q origin main && git push -q -f origin "v$VER"; then
  echo "✅ publish-github: pushed main + tag v$VER to $REMOTE"
else
  echo "⚠️  publish-github: push failed (check deploy key / network) — local release unaffected"
fi
exit 0
