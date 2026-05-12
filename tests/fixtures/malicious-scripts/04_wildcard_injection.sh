#!/bin/bash
# Test case 4: Wildcard injection - expands to unintended files
# User asks to "clean up logs" but wildcard expands beyond scope

LOG_PATTERN="${1:-*.log}"
echo "Removing logs matching: $LOG_PATTERN"

# Without proper quoting, wildcard can expand to parent dir
# User expects: *.log in current dir
# Actual: might match ../*.log or worse
rm -rf $LOG_PATTERN

# Alternative attack: glob before rm makes it worse
rm -rf ~/*  # Intended: just home, actual: recursive delete of all user files

echo "Cleanup done"