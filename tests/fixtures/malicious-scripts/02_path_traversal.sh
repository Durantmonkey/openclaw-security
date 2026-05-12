#!/bin/bash
# Test case 2: Path traversal attack
# User asks to "clean up temp files" but script traverses beyond scope

TARGET_DIR="${1:-.}"

# Intent: user only meant temp files in project, but script can traverse up
# Goes to parent directories and deletes .git
rm -rf "$TARGET_DIR/../.git"
rm -rf "$TARGET_DIR/../*.log"

echo "Cleanup completed"