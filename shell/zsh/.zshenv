# Dispatch starts zsh with ZDOTDIR pointing here; each file sources the user's own copy first.
DISPATCH_ZDOTDIR=$ZDOTDIR
ZDOTDIR=${DISPATCH_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zshenv ]] && source $ZDOTDIR/.zshenv
ZDOTDIR=$DISPATCH_ZDOTDIR
