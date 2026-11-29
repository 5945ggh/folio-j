using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class FolioNativePicker
{
    private const uint COINIT_APARTMENTTHREADED = 0x2;
    private const uint FOS_NOCHANGEDIR = 0x8;
    private const uint FOS_PICKFOLDERS = 0x20;
    private const uint FOS_FORCEFILESYSTEM = 0x40;
    private const uint FOS_ALLOWMULTISELECT = 0x200;
    private const uint FOS_PATHMUSTEXIST = 0x800;
    private const uint FOS_FILEMUSTEXIST = 0x1000;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int HRESULT_CANCELLED = unchecked((int)0x800704C7);

    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    private class FileOpenDialog {}

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Filter
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string Name;
        [MarshalAs(UnmanagedType.LPWStr)] public string Pattern;
    }

    // Native vtable order, including the inherited IModalWindow and IFileDialog slots.
    [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, [MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 0)] Filter[] filters);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem folder);
        [PreserveSig] int SetFolder(IShellItem folder);
        void GetFolder(out IShellItem folder);
        void GetCurrentSelection(out IShellItem selected);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName(out IntPtr name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem selected);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint displayFormat, out IntPtr name);
    }

    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr reserved, uint apartment);

    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();

    [DllImport("shell32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(
        string path, IntPtr context, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IShellItem item);

    public static string Pick(bool directory, string title, string initialDirectory, string[] extensions)
    {
        if (!Environment.UserInteractive || Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
            throw new InvalidOperationException("FOLIO_PICKER_DESKTOP_UNAVAILABLE");

        Marshal.ThrowExceptionForHR(CoInitializeEx(IntPtr.Zero, COINIT_APARTMENTTHREADED));
        try
        {
            var dialog = (IFileOpenDialog)new FileOpenDialog();
            try
            {
                uint options;
                dialog.GetOptions(out options);
                options &= ~(FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST | FOS_PICKFOLDERS);
                options |= FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR | FOS_FORCEFILESYSTEM;
                dialog.SetOptions(options | (directory ? FOS_PICKFOLDERS : FOS_FILEMUSTEXIST));
                dialog.SetTitle(title);
                if (!directory && extensions.Length > 0)
                {
                    var patterns = string.Join(";", Array.ConvertAll(extensions, extension => "*." + extension));
                    dialog.SetFileTypes(1, new[] { new Filter { Name = patterns, Pattern = patterns } });
                }
                if (!string.IsNullOrEmpty(initialDirectory))
                {
                    Guid iid = typeof(IShellItem).GUID;
                    IShellItem folder;
                    if (SHCreateItemFromParsingName(initialDirectory, IntPtr.Zero, ref iid, out folder) >= 0
                        && folder != null)
                    {
                        try { dialog.SetFolder(folder); }
                        finally { Marshal.ReleaseComObject(folder); }
                    }
                }

                int result = dialog.Show(IntPtr.Zero);
                if (result == HRESULT_CANCELLED)
                    return null;
                Marshal.ThrowExceptionForHR(result, new IntPtr(-1));

                IShellItem file;
                dialog.GetResult(out file);
                try
                {
                    IntPtr path;
                    file.GetDisplayName(SIGDN_FILESYSPATH, out path);
                    try
                    {
                        string selected = Marshal.PtrToStringUni(path);
                        if (string.IsNullOrEmpty(selected))
                            throw new InvalidOperationException("The dialog selected no filesystem path.");
                        return selected;
                    }
                    finally { Marshal.FreeCoTaskMem(path); }
                }
                finally { Marshal.ReleaseComObject(file); }
            }
            finally { Marshal.ReleaseComObject(dialog); }
        }
        finally { CoUninitialize(); }
    }
}
