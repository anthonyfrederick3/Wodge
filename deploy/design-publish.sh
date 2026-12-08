#!/usr/bin/env bash
#
# Publish the TWO fork-built design-tier images to a private registry so that
# consumers never clone the Penpot fork.
#
# The design tier is four images. Two build from THIS repo + board-kit, which a
# consumer already has:
#   - chat-web            (deploy/Dockerfile)
#   - chat-design-gateway (design-gateway/Dockerfile)
# Two build ONLY from the Penpot fork, which a consumer should NOT need:
#   - penpot-backend       (the PATCHED backend: design-scope enforcement in
#                           binfile/common + the internal design-admin API — see
#                           the fork's backend/src/app/http/design_*.clj; the
#                           stock penpotapp/backend has neither)
#   - penpot-design-assets (the prebuilt embed bundle: embed.js/-libs/wasm/css)
#
# This script tags two ALREADY-BUILT local images for your registry and pushes
# them, then prints DIGEST-pinned refs to paste into design.env. Run it once per
# release of the fork; consumers then `docker login` + `docker compose up` and
# pull them, building web + gateway from their own Chat + board-kit checkout.
#
# Build the two images first (this script does not — building the patched backend
# needs devenv and the embed bundle needs the JDK + wasm toolchain):
#   deploy/design-gate.sh --rebuild      # builds all four + proves the boundary
# or build just these two by hand (see deploy/README.md and the fork's manage.sh:
# build-backend-bundle / build-backend-docker-image, then collect-embed-dist +
# Dockerfile.design-assets). Point LOCAL_BACKEND_IMAGE / LOCAL_ASSETS_IMAGE at
# whatever tags that produced (defaults below match the current fork outputs).
#
# It publishes to a PRIVATE registry by default (GHCR): the patched image is
# Penpot-derived and, while the upstream advisories are pre-disclosure, must not
# be public. Pushing to a private repo does not make it private — set the repo's
# visibility to private in the registry UI (GHCR packages default to private on
# first push under a user/org, but VERIFY it).
#
# Prereqs:
#   docker login ghcr.io            # a PAT with write:packages, as yourself
#   REGISTRY / NAMESPACE set below (or via env / flags)
#
# Usage:
#   deploy/design-publish.sh --namespace <org-or-user> [--tag <tag>] [--build]
#   REGISTRY=ghcr.io NAMESPACE=teambespin deploy/design-publish.sh
#
# Flags:
#   --namespace N   registry namespace (GH org or user). REQUIRED.
#   --registry R    registry host (default: ghcr.io).
#   --tag T         image tag (default: fork short SHA, e.g. dc6493f400).
#   --build         rebuild both images from the fork first (heavy: backend
#                   bundle + embed release). Default: tag the existing local
#                   images (LOCAL_BACKEND_IMAGE / LOCAL_ASSETS_IMAGE).
#   --dry-run       tag locally + print what WOULD push; do not push.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHAT_ROOT="$(cd "$HERE/.." && pwd)"
FORK="${PENPOT_FORK:-$HOME/Documents/projects/Penpot/penpot}"

REGISTRY="${REGISTRY:-ghcr.io}"
NAMESPACE="${NAMESPACE:-}"
TAG="${DESIGN_TAG:-}"
BUILD=""
DRY_RUN=""
# The local images this tags when not --build. Defaults match the current fork
# build outputs; override if yours differ.
LOCAL_BACKEND_IMAGE="${LOCAL_BACKEND_IMAGE:-penpotapp/backend:patched-design-3d63f78}"
LOCAL_ASSETS_IMAGE="${LOCAL_ASSETS_IMAGE:-penpot-design-assets:design-teamboot}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --namespace) NAMESPACE="$2"; shift 2;;
    --registry)  REGISTRY="$2"; shift 2;;
    --tag)       TAG="$2"; shift 2;;
    --build)     BUILD=1; shift;;
    --dry-run)   DRY_RUN=1; shift;;
    *) echo "unknown arg: $1" >&2; exit 2;;
  esac
done

die() { echo "ERROR: $*" >&2; exit 1; }
info() { echo ">> $1"; }

[[ -n "$NAMESPACE" ]] || die "set --namespace <org-or-user> (or NAMESPACE=...)"
if [[ -z "$TAG" ]]; then
  TAG="$(git -C "$FORK" rev-parse --short HEAD 2>/dev/null)" \
    || die "could not read the fork's HEAD for a default tag; pass --tag"
fi

BACKEND_REPO="$REGISTRY/$NAMESPACE/penpot-backend"
ASSETS_REPO="$REGISTRY/$NAMESPACE/penpot-design-assets"

# Optionally rebuild both images from the fork. Same commands the deploy gate
# uses (deploy/design-gate.sh build_images), kept in step with it.
if [[ -n "$BUILD" ]]; then
  info "rebuilding patched backend from fork source (devenv; heavy)"
  ( cd "$FORK" && ./manage.sh build-backend-bundle \
      && ./manage.sh build-backend-docker-image --tag "patched-$TAG" )
  LOCAL_BACKEND_IMAGE="penpotapp/backend:patched-$TAG"

  info "rebuilding the embed bundle + assets image from fork source"
  export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk}"
  export PATH="$JAVA_HOME/bin:$PATH"
  ( cd "$FORK/frontend" \
      && clojure -M:dev:shadow-cljs release embed \
      && node scripts/build-embed-libs.js \
      && node scripts/collect-embed-dist.js )
  docker build -f "$FORK/docker/images/Dockerfile.design-assets" \
    -t "penpot-design-assets:$TAG" "$FORK/frontend/target/embed-dist"
  LOCAL_ASSETS_IMAGE="penpot-design-assets:$TAG"
fi

# The images must exist locally before we can tag them.
docker image inspect "$LOCAL_BACKEND_IMAGE" >/dev/null 2>&1 \
  || die "local backend image not found: $LOCAL_BACKEND_IMAGE (build it, or pass --build / LOCAL_BACKEND_IMAGE=...)"
docker image inspect "$LOCAL_ASSETS_IMAGE" >/dev/null 2>&1 \
  || die "local assets image not found: $LOCAL_ASSETS_IMAGE (build it, or pass --build / LOCAL_ASSETS_IMAGE=...)"

info "tagging"
docker tag "$LOCAL_BACKEND_IMAGE" "$BACKEND_REPO:$TAG"
docker tag "$LOCAL_ASSETS_IMAGE"  "$ASSETS_REPO:$TAG"
echo "  $LOCAL_BACKEND_IMAGE -> $BACKEND_REPO:$TAG"
echo "  $LOCAL_ASSETS_IMAGE  -> $ASSETS_REPO:$TAG"

if [[ -n "$DRY_RUN" ]]; then
  info "dry run — not pushing. Would push:"
  echo "  $BACKEND_REPO:$TAG"
  echo "  $ASSETS_REPO:$TAG"
  exit 0
fi

# Push. Fails loudly (and early) if not logged in — no silent public leak.
info "pushing to $REGISTRY (must be logged in: docker login $REGISTRY)"
docker push "$BACKEND_REPO:$TAG"
docker push "$ASSETS_REPO:$TAG"

# Read back the pushed digests so the deployment can pin by content, not tag.
digest_of() {
  docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1" \
    | grep "^$2@sha256:" | head -1
}
BACKEND_REF="$(digest_of "$BACKEND_REPO:$TAG" "$BACKEND_REPO")"
ASSETS_REF="$(digest_of "$ASSETS_REPO:$TAG" "$ASSETS_REPO")"

echo
info "published. Pin these DIGEST refs in design.env (tags are mutable; digests are not):"
echo "DESIGN_BACKEND_IMAGE=${BACKEND_REF:-$BACKEND_REPO:$TAG}"
echo "DESIGN_ASSETS_IMAGE=${ASSETS_REF:-$ASSETS_REPO:$TAG}"
echo
info "reminder: confirm both packages are PRIVATE in $REGISTRY while the upstream advisories are pre-disclosure."
