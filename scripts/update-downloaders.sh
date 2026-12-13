#!/bin/sh
# Script to update yt-dlp and gallery-dl via pip
# Can be called by cron or manually

set -e

verbose() {
    if [ "${LOG_LEVEL:-}" = "verbose" ]; then
        printf '%s\n' "$*"
    fi
}

verbose "[$(date '+%Y-%m-%d %H:%M:%S')] Starting downloader update check..."

# Function to check and update a package
update_package() {
    PACKAGE=$1
    COMMAND=$2
    
    verbose ""
    verbose "=== $PACKAGE ==="
    
    # Get current version
    CURRENT_VERSION=$($COMMAND --version 2>/dev/null || echo "not installed")
    verbose "[$(date '+%Y-%m-%d %H:%M:%S')] Current version: $CURRENT_VERSION"
    
    # Fetch latest version from PyPI
    LATEST_VERSION=$(wget -qO- "https://pypi.org/pypi/$PACKAGE/json" | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4)
    verbose "[$(date '+%Y-%m-%d %H:%M:%S')] Latest version: $LATEST_VERSION"
    
    # Always resolve yt-dlp extras, even when its version is unchanged, so an
    # existing container also acquires missing browser-impersonation support.
    if [ "$PACKAGE" != "yt-dlp" ] && [ "$CURRENT_VERSION" = "$LATEST_VERSION" ]; then
        verbose "[$(date '+%Y-%m-%d %H:%M:%S')] $PACKAGE is already up to date"
        return 0
    fi
    
    # Update package
    verbose "[$(date '+%Y-%m-%d %H:%M:%S')] Updating $PACKAGE..."
    set -- install --break-system-packages -U
    case "${LOG_LEVEL:-}" in
        verbose) ;;
        error) set -- "$@" -qq ;;
        *) set -- "$@" -q ;;
    esac
    if [ "$PACKAGE" = "yt-dlp" ]; then
        pip "$@" "yt-dlp[default,curl-cffi]"
    else
        pip "$@" "$PACKAGE"
    fi
    
    # Verify update
    NEW_VERSION=$($COMMAND --version 2>/dev/null || echo "unknown")
    if [ "${LOG_LEVEL:-}" = "verbose" ]; then
        echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✓ Successfully updated $PACKAGE to version $NEW_VERSION"
    elif [ "$NEW_VERSION" != "$CURRENT_VERSION" ]; then
        case "${LOG_LEVEL:-}" in
            warn|error) ;;
            *) echo "[$(date '+%Y-%m-%d %H:%M:%S')] Updated $PACKAGE: $CURRENT_VERSION -> $NEW_VERSION" ;;
        esac
    fi
}

# Update both downloaders
update_package "yt-dlp" "yt-dlp"
update_package "gallery-dl" "gallery-dl"

verbose ""
verbose "[$(date '+%Y-%m-%d %H:%M:%S')] Update check complete"