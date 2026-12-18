set -gx EDITOR hx

set -gx fzf_fd_opts --hidden

# WSL: Proton Pass desktop serves its SSH agent on the Windows agent pipe, which only
# Windows OpenSSH can reach. ssh.exe reads the Windows ~/.ssh/config (not WSL's).
if string match -qi '*microsoft*' </proc/sys/kernel/osrelease
    set -gx GIT_SSH_COMMAND ssh.exe
    alias ssh ssh.exe
    alias ssh-add ssh-add.exe
end

# Proton Pass CLI: keep the key on disk (must match bash and T3 Code's env, or pass-cli force-logs out)
set -gx PROTON_PASS_KEY_PROVIDER fs
