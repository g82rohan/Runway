#!/bin/sh
# Syntax-check every JS module without Node, using the JavaScriptCore shell that ships with macOS.
# Usage: tools/check.sh [file ...]   (defaults to every file under public/js)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$(dirname "$0")/.." || exit 1
[ $# -eq 0 ] && set -- $(find public/js -name '*.js' | sort)
fail=0
for f in "$@"; do
  out=$("$JSC" -e "try { checkModuleSyntax(readFile('$f')); } catch (e) { print(String(e) + (e.line ? ' (line ' + e.line + ')' : '')); }" 2>&1)
  if [ -n "$out" ]; then echo "FAIL $f: $out"; fail=1; else echo "ok   $f"; fi
done
exit $fail
