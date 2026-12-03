# Loads the environment the boot phases exported (/run/agentor/env.sh), so
# every way into the worker sees the same variables as the tmux windows:
#   - /etc/profile.d/agentor.sh is a symlink to this file (login shells: ssh,
#     `bash -l`, new tmux windows — tmux starts login shells)
#   - the image sets BASH_ENV to this file (non-interactive bash: `docker exec
#     … bash -c`, the orchestrator's exec API, every bash script)
#   - the first line of /etc/bash.bashrc sources it (interactive non-login
#     bash such as `docker exec -it … bash`, and commands run over ssh — bash
#     started by sshd reads bash.bashrc, not BASH_ENV)
# The guard makes it load once per process tree, so a variable a caller sets
# explicitly (`FOO=x bash script.sh`) is not reset by a nested shell.
# POSIX sh on purpose: `sh -l` (dash) reads /etc/profile.d too. Must never print.
if [ -z "${AGENTOR_ENV_LOADED:-}" ] && [ -r /run/agentor/env.sh ]; then
    . /run/agentor/env.sh
    AGENTOR_ENV_LOADED=1
    export AGENTOR_ENV_LOADED
fi
