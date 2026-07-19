#!/bin/sh
SRC="/mnt/c/Users/chira/Desktop/rot/Multi Agent Orchestration/opencode-dev"
DST="/home/chira/opencode-dev"

# Copy root files (no node_modules)
cd "$SRC"
for f in * .*; do
  [ "$f" = "." ] && continue
  [ "$f" = ".." ] && continue
  [ "$f" = "node_modules" ] && continue
  [ -e "$DST/$f" ] && continue
  cp -r "$f" "$DST/" 2>/dev/null
done

# Copy packages source (no node_modules)
mkdir -p "$DST/packages"
for pkg in packages/*/; do
  name=$(basename "$pkg")
  mkdir -p "$DST/packages/$name"
  cd "$SRC/$pkg"
  for f in * .*; do
    [ "$f" = "." ] && continue
    [ "$f" = ".." ] && continue
    [ "$f" = "node_modules" ] && continue
    [ "$f" = ".bun" ] && continue
    [ "$f" = "dist" ] && continue
    cp -r "$f" "$DST/packages/$name/" 2>/dev/null
  done
done

echo "COPY DONE"
