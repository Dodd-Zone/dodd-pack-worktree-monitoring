using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Windows PowerShell loads this source in a short-lived process. A retained
// handle owns every disposition. Names are only used to acquire handles.
public sealed class ResidualTree : IDisposable
{
    const string Kernel = "kernel32.dll";
    const uint ReadData = 1, ReadAttributes = 0x80, Delete = 0x10000, ShareRead = 1, ShareAll = 7;
    const uint OpenExisting = 3, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
    const uint DirectoryAttribute = 0x10, ReparsePoint = 0x400, ReadOnly = 1;
    const int BasicInfoClass = 0, DispositionInfoClass = 4, FileIdInfoClass = 18, DispositionInfoExClass = 21;
    const uint DeleteIgnoringReadOnly = 0x11;
    const int MaxEntries = 100000;
    const int FullDirectoryInfo = 14, RestartFullDirectoryInfo = 15, NoMoreFiles = 18;

    [StructLayout(LayoutKind.Sequential)]
    struct HandleInfo
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo
    {
        public long Created, Accessed, Written, Changed;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileIdInfo { public ulong Volume, Low, High; }

    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetVolumePathNameW(string path, StringBuilder mount, uint length);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int type, out FileIdInfo info, int size);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref uint flags, int size);
    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetVolumeNameForVolumeMountPointW(string root, StringBuilder volume, uint length);
    [DllImport(Kernel, CharSet = CharSet.Unicode)]
    static extern uint GetDriveTypeW(string root);
    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle, IntPtr label, uint labelSize,
        out uint serial, out uint maxComponent, out uint flags, StringBuilder fs, uint fsSize);
    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out HandleInfo info);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int type, out BasicInfo info, int size);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int type, IntPtr buffer, int size);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref byte disposition, int size);

    sealed class Entry
    {
        public SafeFileHandle Handle;
        public string Path, Identity, FileId;
        public bool Directory, Shared;
        public HashSet<string> Children;
    }

    readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
    readonly Dictionary<string, Entry> byName = new Dictionary<string, Entry>(StringComparer.Ordinal);
    readonly List<Entry> entries = new List<Entry>();
    // The last pinned name of each file that has several names.
    readonly Dictionary<string, Entry> shared = new Dictionary<string, Entry>(StringComparer.Ordinal);
    readonly string target;
    bool sealedTree, refs;

    static void Require(bool condition, string reason)
    {
        if (!condition) throw new IOException(reason);
    }

    static void Check(bool success, string operation)
    {
        if (!success) throw new IOException(operation + " failed (Win32 " + Marshal.GetLastWin32Error() + ")");
    }

    static void Component(string name)
    {
        Require(name.Length > 0 && !name.EndsWith(".") && !name.EndsWith(" ") &&
            name.IndexOfAny(Path.GetInvalidFileNameChars()) < 0, "unsupported path component");
    }

    SafeFileHandle Open(string absolute, uint access, uint share)
    {
        var h = CreateFileW(absolute, access, share, IntPtr.Zero, OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
        Check(!h.IsInvalid, "pin (in use or inaccessible)");
        handles.Add(h);
        var actual = new StringBuilder(32768);
        uint len = GetFinalPathNameByHandleW(h, actual, (uint)actual.Capacity, 1); // VOLUME_NAME_GUID
        Require(len > 0 && len < actual.Capacity && actual.ToString() == absolute, "redirected or noncanonical path");
        return h;
    }

    public ResidualTree(string root, string path)
    {
        Require(path.Length > 3 && path[1] == ':' && path[2] == '\\' &&
            path.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.Ordinal), "unsupported recovery root");
        // The volume can be a drive or mounted as a folder. Its GUID, not the path to it, names it from here on.
        var found = new StringBuilder(32768);
        Check(GetVolumePathNameW(path, found, (uint)found.Capacity), "find the volume");
        string mount = found.ToString();
        Require(mount.EndsWith("\\") && (root.TrimEnd('\\') + "\\").StartsWith(mount, StringComparison.Ordinal), "unsupported recovery root");
        var volume = new StringBuilder(64);
        Check(GetVolumeNameForVolumeMountPointW(mount, volume, 64), "resolve local volume");
        Require(GetDriveTypeW(volume.ToString()) == 3, "requires a local fixed volume");
        string[] parts = path.Substring(mount.Length).Split('\\');
        // Walk from the volume GUID root, independent of later drive-letter changes.
        string prefix = volume.ToString().TrimEnd('\\');
        try
        {
            for (int i = 0; i < parts.Length; i++)
            {
                Component(parts[i]);
                prefix += "\\" + parts[i];
                if (i == parts.Length - 1) break;
                var h = Open(prefix, ReadAttributes | ReadData, ShareRead);
                HandleInfo info;
                Check(GetFileInformationByHandle(h, out info), "inspect ancestor");
                Require((info.Attributes & (DirectoryAttribute | ReparsePoint)) == DirectoryAttribute,
                    "redirected or invalid ancestor");
            }
            target = prefix;
        }
        catch { Dispose(); throw; }
    }

    static ulong Pair(uint high, uint low) { return ((ulong)high << 32) | low; }
    static long UnixNs(long ticks) { return checked((ticks - 116444736000000000L) * 100); }

    // Reads everything again through the handle, so it speaks of the object that handle will delete.
    // A shared entry had several names or was read-only: deleting another name of it, or Git clearing the
    // attribute, changes its change time and link count, so those two are not compared. A folder may be read-only.
    bool Verify(Entry entry)
    {
        HandleInfo f;
        BasicInfo b;
        Check(GetFileInformationByHandle(entry.Handle, out f), "read file ID");
        Check(GetFileInformationByHandleEx(entry.Handle, BasicInfoClass, out b, Marshal.SizeOf(typeof(BasicInfo))), "read times");
        bool readOnly = (b.Attributes & ReadOnly) != 0;
        Require((b.Attributes & ReparsePoint) == 0 && (!readOnly || entry.Shared || entry.Directory) &&
            ((b.Attributes & DirectoryAttribute) != 0) == entry.Directory &&
            (entry.Directory || entry.Shared || f.Links == 1), "unsupported attributes or link count");
        var id = String.Format(CultureInfo.InvariantCulture, "{0}:{1}:{2}",
            f.Volume, Pair(f.IndexHigh, f.IndexLow), UnixNs(b.Created));
        if (!entry.Directory) id += String.Format(CultureInfo.InvariantCulture, ":{0}:{1}:{2}",
            Pair(f.SizeHigh, f.SizeLow), UnixNs(b.Written), entry.Shared ? "*" : (object)UnixNs(b.Changed));
        Require(id == entry.Identity, "different filesystem identity or changed entry");
        // The 64-bit ID above is not promised to be unique on ReFS; the 128-bit one is.
        Require(!refs || entry.FileId == null || entry.FileId == FileId(entry.Handle), "different file ID");
        return readOnly;
    }

    static string FileId(SafeFileHandle handle)
    {
        FileIdInfo id;
        Check(GetFileInformationByHandleEx(handle, FileIdInfoClass, out id, Marshal.SizeOf(typeof(FileIdInfo))), "read 128-bit file ID");
        return id.High.ToString("x16") + id.Low.ToString("x16");
    }

    string FileSystem(SafeFileHandle handle)
    {
        var fs = new StringBuilder(32);
        uint serial, max, flags;
        Check(GetVolumeInformationByHandleW(handle, IntPtr.Zero, 0, out serial, out max, out flags, fs, 32), "identify filesystem");
        refs = fs.ToString() == "ReFS";
        Require(refs || fs.ToString() == "NTFS", "requires an NTFS or ReFS volume");
        return fs.ToString();
    }

    public string FileSystem()
    {
        using (var h = Open(target, ReadAttributes, ShareAll)) return FileSystem(h);
    }

    // The 128-bit ID of an entry before Git's removal. Shares everything: nothing is pinned or deleted.
    public string Identify(string name, bool directory, string identity)
    {
        string path = name == "" ? target : target + "\\" + name;
        using (var h = Open(path, ReadAttributes, ShareAll))
        {
            Verify(new Entry { Handle = h, Directory = directory, Identity = identity, Shared = identity.EndsWith(":*") });
            return FileId(h);
        }
    }

    public void Pin(string name, bool directory, string identity, string fileId)
    {
        Require(!sealedTree && entries.Count < MaxEntries, "invalid inventory");
        if (entries.Count == 0) Require(name == "" && directory, "missing inventory root");
        else
        {
            int split = name.LastIndexOf('\\');
            string leaf = name.Substring(split + 1);
            Component(leaf);
            Entry parent;
            Require(byName.TryGetValue(split < 0 ? "" : name.Substring(0, split), out parent) &&
                parent.Directory && parent.Children.Add(leaf), "invalid inventory parent or duplicate");
        }
        var entry = new Entry { Path = name == "" ? target : target + "\\" + name, Directory = directory,
            Identity = identity, FileId = fileId, Shared = !directory && identity.EndsWith(":*"),
            Children = directory ? new HashSet<string>(StringComparer.Ordinal) : null };
        if (entry.Shared)
        {
            // One exclusive handle covers a file under all its names. Hand it from name to name: Remove runs
            // backwards, so the last name goes first and each earlier one is opened again after it.
            string file = identity.Substring(0, identity.IndexOf(':', identity.IndexOf(':') + 1));
            Entry earlier;
            if (shared.TryGetValue(file, out earlier)) { earlier.Handle.Dispose(); earlier.Handle = null; }
            shared[file] = entry;
        }
        entry.Handle = Open(entry.Path, ReadAttributes | ReadData | Delete, 0);
        if (entries.Count == 0) FileSystem(entry.Handle);
        Require(!refs || !String.IsNullOrEmpty(fileId), "missing 128-bit file ID");
        Verify(entry);
        entries.Add(entry);
        byName.Add(name, entry);
    }

    // Enumerate through the directory handle itself. A second pathname open
    // for enumeration would conflict with our own exclusive directory handle.
    static void MatchChildren(Entry entry, IntPtr buffer)
    {
        const int size = 65536, nameOffset = 68; // FILE_FULL_DIR_INFO.FileName
        var remaining = new HashSet<string>(entry.Children, StringComparer.Ordinal);
        int infoClass = RestartFullDirectoryInfo;
        while (GetFileInformationByHandleEx(entry.Handle, infoClass, buffer, size))
        {
            infoClass = FullDirectoryInfo;
            int offset = 0;
            while (true)
            {
                int next = Marshal.ReadInt32(buffer, offset);
                int bytes = Marshal.ReadInt32(buffer, offset + 60);
                Require(bytes > 0 && bytes % 2 == 0 && bytes <= size - offset - nameOffset, "invalid directory information");
                string name = Marshal.PtrToStringUni(IntPtr.Add(buffer, offset + nameOffset), bytes / 2);
                Require(name == "." || name == ".." || remaining.Remove(name), "unexpected directory entry");
                if (next == 0) break;
                Require(next >= nameOffset + bytes && next <= size - offset - nameOffset, "invalid directory offset");
                offset += next;
            }
        }
        Require(Marshal.GetLastWin32Error() == NoMoreFiles && remaining.Count == 0, "directory inventory changed or unavailable");
    }

    public void VerifyInventory()
    {
        Require(entries.Count > 0, "missing root");
        IntPtr buffer = Marshal.AllocHGlobal(65536);
        try { foreach (var entry in entries) if (entry.Directory) MatchChildren(entry, buffer); }
        finally { Marshal.FreeHGlobal(buffer); }
        sealedTree = true;
    }

    public void Remove()
    {
        Require(sealedTree, "inventory not verified");
        VerifyInventory();
        for (int i = entries.Count - 1; i >= 0; --i)
        {
            var entry = entries[i];
            if (entry.Handle == null) entry.Handle = Open(entry.Path, ReadAttributes | ReadData | Delete, 0);
            byte delete = 1;
            uint flags = DeleteIgnoringReadOnly;
            Check(Verify(entry) ? SetFileInformationByHandle(entry.Handle, DispositionInfoExClass, ref flags, 4)
                : SetFileInformationByHandle(entry.Handle, DispositionInfoClass, ref delete, 1), "delete by handle");
            entry.Handle.Dispose(); // classic NTFS disposition requires an empty directory
        }
    }

    public void Dispose()
    {
        for (int i = handles.Count - 1; i >= 0; --i) handles[i].Dispose();
        handles.Clear();
    }
}
