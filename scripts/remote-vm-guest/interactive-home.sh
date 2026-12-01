# pi-web-ui canonicalizes terminal cwd. Restore the login spelling only when
# already at home; never move a terminal out of a selected project.
if [[ $- == *i* && ${HOME:-} == /home/mapache && . -ef "$HOME" ]]; then
  cd -L -- "$HOME"
fi
