#!/usr/bin/env bash
# pre-commit-secret-scan.sh — catches LiteLLM master keys, GCP
# service-account JSON blobs, and provider API keys in staged content
# before they're committed.
#
# Patterns based on the real secrets this repo actually handles (see
# .github/workflows/cloud-agent.yml): LITELLM_MASTER_KEY (openssl rand
# -hex 32 output, sometimes prefixed sk-), GCP_SA_KEY/
# VERTEX_CREDENTIALS_JSON (a full service-account JSON key file).
# Added 2026-11-12 (SECURITY-BY-DESIGN-a; сама группа создана 2026-11-03):
# nvapi- (NVIDIA), gsk_ (Groq), eyJ (JWT/Turso), AIza (Google).
#
# Install: ln -sf ../../scripts/pre-commit-secret-scan.sh .git/hooks/pre-commit
# (run from the repo root) — a symlink, not a copy, so future edits to
# this script apply without reinstalling the hook.
set -euo pipefail

files=$(git diff --cached --name-only --diff-filter=ACM)
[ -z "$files" ] && exit 0

found=0

while IFS= read -r f; do
    [ -f "$f" ] || continue
    content=$(git show ":$f" 2>/dev/null) || continue

    # GCP service-account JSON key: the combination of these two markers
    # together is specific enough to avoid false positives on ordinary
    # JSON/docs mentioning one or the other in isolation.
    if printf '%s' "$content" | grep -q '"type"[[:space:]]*:[[:space:]]*"service_account"' \
       && printf '%s' "$content" | grep -q 'BEGIN PRIVATE KEY'; then
        echo "SECRET-SCAN: $f looks like a GCP service-account JSON key (service_account + private key block)" >&2
        found=1
    fi

    # LiteLLM master key: 'sk-' + 20+ alnum, or a bare 64-char hex string
    # (the openssl rand -hex 32 shape) assigned near a *MASTER_KEY*-named
    # variable.
    if printf '%s' "$content" | grep -qE 'sk-[A-Za-z0-9_-]{20,}'; then
        echo "SECRET-SCAN: $f contains an sk-... style key (LiteLLM master key shape)" >&2
        found=1
    fi
    if printf '%s' "$content" | grep -qiE '(MASTER_KEY|LITELLM_MASTER_KEY)[[:space:]]*[:=][[:space:]]*["'"'"']?[a-f0-9]{64}["'"'"']?'; then
        echo "SECRET-SCAN: $f assigns a 64-char hex value to a *MASTER_KEY* name (LiteLLM master key shape)" >&2
        found=1
    fi

    # NVIDIA API key: nvapi- followed by alnum/underscore/hyphen (DSH_NVIDIA_KEY / NVIDIA_API_KEY)
    if printf '%s' "$content" | grep -qE 'nvapi-[A-Za-z0-9_-]{20,}'; then
        echo "SECRET-SCAN: $f contains an nvapi-... key (NVIDIA API key shape)" >&2
        found=1
    fi

    # Groq API key: gsk_ followed by alnum/underscore (GROQ_API_KEY)
    if printf '%s' "$content" | grep -qE 'gsk_[A-Za-z0-9_-]{20,}'; then
        echo "SECRET-SCAN: $f contains a gsk_... key (Groq API key shape)" >&2
        found=1
    fi

    # JWT tokens: eyJ followed by base64url chars (including TURSO_AUTH_TOKEN)
    # JWTs have three base64url segments separated by dots; we match the
    # characteristic 'eyJ' prefix and at least two dots to avoid false
    # positives on random base64 strings.
    if printf '%s' "$content" | grep -qE 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+'; then
        echo "SECRET-SCAN: $f contains an eyJ... JWT token (likely TURSO_AUTH_TOKEN or similar)" >&2
        found=1
    fi

    # Google API key: AIza followed by alnum/underscore/hyphen (GOOGLE_API_KEY)
    # Real keys are 39 chars total: "AIza" + 35 base64url chars.
    if printf '%s' "$content" | grep -qE 'AIza[A-Za-z0-9_-]{20,}'; then
        echo "SECRET-SCAN: $f contains an AIza... key (Google API key shape)" >&2
        found=1
    fi
done <<< "$files"

if [ "$found" = "1" ]; then
    echo "SECRET-SCAN: commit blocked. Remove the secret (use \${{ secrets.* }} / an env var reference instead of a literal value) and try again." >&2
    echo "SECRET-SCAN: to bypass deliberately (never for a real secret): git commit --no-verify" >&2
    exit 1
fi

exit 0
