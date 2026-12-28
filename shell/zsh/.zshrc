ZDOTDIR=${DISPATCH_USER_ZDOTDIR:-$HOME}
# /etc/zshrc set HISTFILE while ZDOTDIR still pointed here, which put history in Dispatch's own folder
# (inside the app bundle once installed). Point it back before the user's .zshrc, so theirs still wins.
HISTFILE=$ZDOTDIR/.zsh_history
[[ -f $ZDOTDIR/.zshrc ]] && source $ZDOTDIR/.zshrc
# ZDOTDIR stays on the user's folder from here, so .zlogin and child shells see their real setup.
unset DISPATCH_ZDOTDIR

# OSC 7 tells Dispatch the current folder after every command (drives the file tree and git info).
# OSC 633;D;<exit code> (VS Code's "command finished" mark) comes first, so Dispatch can close the
# command's block; it must read $? before anything else in precmd changes it.
_dispatch_report_cwd() {
  local exit=$?
  printf '\e]633;D;%s\a' "$exit"
  local p=${PWD//\%/%25}
  printf '\e]7;file://%s%s\a' "$HOST" "${p// /%20}"
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _dispatch_report_cwd

# OSC 633;C (VS Code's "command started" mark) tells Dispatch the shell left its prompt, so
# palette commands open a split instead of typing into Claude, vim or a dev server.
_dispatch_report_busy() { printf '\e]633;C\a' }
add-zsh-hook preexec _dispatch_report_busy

# `ls` (no options, folder arguments only) shows a one-level tree with folders first and
# .gitignore applied; `lt` goes two levels (LT_DEPTH to change). `ls -la`, `ls *.ts` and
# Claude Code's own shells (CLAUDECODE is set) keep plain ls so scripts and Claude see normal output.
if [[ -o interactive && -z $CLAUDECODE ]] && (( $+commands[tree] )); then
  ls() {
    local arg
    for arg in "$@"; do
      if [[ $arg == -* || ! -d $arg ]]; then
        command ls "$@"
        return
      fi
    done
    command tree -C --dirsfirst --gitignore -L 1 "$@"
  }
  lt() { command tree -C --dirsfirst --gitignore -L "${LT_DEPTH:-2}" "$@"; }
fi

# Dispatch prompt setting: Warp-style chips for the folder, git branch and time, then input on its own
# line after a ❯ that turns red when the last command failed. No user@host, and no git status, which is
# slow in big repos (the pane bar shows the changes). Prompt themes that redraw PROMPT keep theirs.
if [[ -n $DISPATCH_SHORT_PROMPT ]]; then
  autoload -Uz vcs_info
  zstyle ':vcs_info:*' enable git
  zstyle ':vcs_info:git:*' formats '%b'
  zstyle ':vcs_info:git:*' actionformats '%b|%a'
  _dispatch_branch_chip() {
    vcs_info
    _dispatch_branch=
    [[ -n $vcs_info_msg_0_ ]] && _dispatch_branch=" %K{#292e42}%F{#bb9af7} $vcs_info_msg_0_ %f%k"
  }
  add-zsh-hook precmd _dispatch_branch_chip
  setopt prompt_subst
  PROMPT=$'%K{#292e42}%F{#7aa2f7} %~ %f%k${_dispatch_branch}'
  PROMPT+=$' %K{#292e42}%F{#737aa2} %D{%-I:%M %p} %f%k\n%(?.%F{#9ece6a}.%F{#f7768e})❯%f '
fi

# Claude sessions started here report status and state to Dispatch; ~/.claude/settings.json stays untouched.
alias claude='command claude --settings "$DISPATCH_HOME/scripts/claude-settings.json"'
