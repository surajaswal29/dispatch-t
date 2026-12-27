# ccterm starts zsh with ZDOTDIR pointing here; each file sources the user's own copy first.
CCTERM_ZDOTDIR=$ZDOTDIR
ZDOTDIR=${CCTERM_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zshenv ]] && source $ZDOTDIR/.zshenv
ZDOTDIR=$CCTERM_ZDOTDIR
