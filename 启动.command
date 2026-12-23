#!/bin/zsh
cd -P -- "${0:A:h}" || exit 1
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
python3 -B -u ./comfy_colab.py start
result=$?
if (( result != 0 )); then
  read -r "?按回车关闭窗口 "
fi
exit $result
