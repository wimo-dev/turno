#!/bin/zsh
# page-weight.sh <origin> <path...>: bytes sent for a page's HTML and for every distinct script,
# stylesheet and font under /_next/static that its HTML names, each requested with Brotli.
O=$1; shift
for p in "$@"; do
  html=$(curl -s --compressed "$O$p")
  hb=$(curl -s -o /dev/null -H 'Accept-Encoding: br' -w '%{size_download}' "$O$p")
  urls=$(print -r -- "$html" | grep -oE '/_next/static/[A-Za-z0-9_./~-]+\.(js|css|woff2)' | sort -u)
  js=0; css=0; font=0; n=0
  for u in ${(f)urls}; do
    b=$(curl -s -o /dev/null -H 'Accept-Encoding: br' -w '%{size_download}' "$O$u")
    case $u in *.js) js=$((js+b));; *.css) css=$((css+b));; *.woff2) font=$((font+b));; esac
    n=$((n+1))
  done
  print "$p html=$hb js=$js css=$css font=$font files=$n total=$((hb+js+css+font))"
done
