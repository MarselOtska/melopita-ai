# Only Melopita's zsh tabs start here. Keep the user's environment and tools.
if [[ $MELOPITA_USER_ZDOTDIR == /* && $MELOPITA_USER_ZDOTDIR != $ZDOTDIR ]]; then
    ZDOTDIR=$MELOPITA_USER_ZDOTDIR
else
    ZDOTDIR=$HOME
fi
unset MELOPITA_USER_ZDOTDIR
if [[ -f $ZDOTDIR/.zshenv ]]; then
    source "$ZDOTDIR/.zshenv"
fi

# VS Code restores USER_ZDOTDIR after sourcing this file.
if [[ ${VSCODE_INJECTION-} == 1 ]]; then
    USER_ZDOTDIR=$ZDOTDIR
    HISTFILE=$ZDOTDIR/.zsh_history
fi
if [[ -f $ZDOTDIR/.zshrc && ! $ZDOTDIR/.zshrc -ef ${(%):-%x} ]]; then
    source "$ZDOTDIR/.zshrc"
fi

# Oh My Posh can replace the prompt before VS Code sees command completion.
# Leave other hooks and the user's ordinary terminals alone.
precmd_functions=(${precmd_functions:#_omp_precmd})
preexec_functions=(${preexec_functions:#_omp_preexec})
