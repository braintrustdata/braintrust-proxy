"""Pinned versions for tracing Claude Code runs in CI to Braintrust."""

import re

BT_VERSION = "v0.35.0"
BT_DOWNLOAD_URL = "https://github.com/braintrustdata/bt/releases/download/{version}/bt-{target}.tar.gz"
BT_TARGETS = {
    "X64": "x86_64-unknown-linux-gnu",
    "ARM64": "aarch64-unknown-linux-gnu",
}
BT_SHA256 = {
    "x86_64-unknown-linux-gnu": "0f5e14493ef4b26fa861bbddf1017a5a590bebff5b8a904919a1be40e0f38fb1",
    "aarch64-unknown-linux-gnu": "f4708cd47f6fbf472be7e7fb511d6c9eb35b4cd9b67a8c8be292f0f8adb0233d",
}

PLUGIN_REPO_URL = "https://github.com/braintrustdata/braintrust-claude-plugin"
PLUGIN_COMMIT = "81bbb8340ef4e1b730632bc8d7feac4518d8c9c9"  # v3.1.0
PLUGIN_SUBDIR = "plugins/trace-claude-code"

PROJECT_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
