# Read-only Linux inventory shared by the Agent and SSH. Do not forward mount
# options (they may contain secrets). Preserve kernel escapes in paths.
export LC_ALL=C
awk '
  { for (idx=7;idx<=NF;idx++) if ($idx=="-") break }
  $(idx+1) ~ /^(ext[234]|xfs|btrfs|zfs|f2fs|jfs|reiserfs|bcachefs|ntfs3?|vfat|exfat|fuseblk|ufs)$/ {
    print "M", $3, $5, ($6 ~ /(^|,)ro(,|$)/ ? "ro":"rw"), $(idx+1), $(idx+2)
  }
' /proc/self/mountinfo 2>/dev/null
df -l -k --output=source,fstype,size,used,avail,itotal,iused,iavail,target 2>/dev/null |
  awk '$2 ~ /^(ext[234]|xfs|btrfs|zfs|f2fs|jfs|reiserfs|bcachefs|ntfs3?|vfat|exfat|fuseblk|ufs)$/ { print "F", $0 }'
echo DONE
