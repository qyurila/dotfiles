set -gx EDITOR hx

# SSH agent, in order of preference:
# 1. The agent forwarded into this SSH session (`ssh hiro` from the PC forwards Proton Pass desktop's agent).
# 2. This machine's Proton Pass agent (pass-cli ssh-agent start).
# Otherwise SSH_AUTH_SOCK stays as it was.
function __ssh_agent_answers --argument-names sock
    test -S "$sock"; or return 1
    # ssh-add exits 2 when it can't reach the agent, 0/1 when it can
    SSH_AUTH_SOCK=$sock command ssh-add -l >/dev/null 2>&1
    test $status -ne 2
end
if not set -q SSH_CONNECTION; or not __ssh_agent_answers "$SSH_AUTH_SOCK"
    if __ssh_agent_answers $HOME/.ssh/proton-pass-agent.sock
        set -gx SSH_AUTH_SOCK $HOME/.ssh/proton-pass-agent.sock
    end
end
functions -e __ssh_agent_answers

set -gx fzf_fd_opts --hidden

# WSL: Proton Pass desktop serves its SSH agent on the Windows agent pipe, which only
# Windows OpenSSH can reach. ssh.exe reads the Windows ~/.ssh/config (not WSL's).
if string match -qi '*microsoft*' </proc/sys/kernel/osrelease
    set -gx GIT_SSH_COMMAND ssh.exe
    alias ssh ssh.exe
    alias ssh-add ssh-add.exe
end

# Proton Pass CLI: keep the key on disk (must match bash and environment.d, or pass-cli force-logs out)
set -gx PROTON_PASS_KEY_PROVIDER fs
