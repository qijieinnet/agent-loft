# Called in the elevated installer. Add only SeBatchLogonRight for the selected
# SID and only when Windows rejects a batch logon with error 1385.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class LoftBatchLogon {
    [StructLayout(LayoutKind.Sequential)]
    struct Attributes {
        public uint Length;
        public IntPtr Root, Name;
        public uint Flags;
        public IntPtr Descriptor, Quality;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct LsaString {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool LogonUser(string name, string domain, string password, int type, int provider, out IntPtr token);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr token);
    [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref Attributes attr, uint access, out IntPtr policy);
    [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, ref LsaString rights, uint count);
    [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, byte all, ref LsaString rights, uint count);
    [DllImport("advapi32.dll")] static extern uint LsaNtStatusToWinError(uint status);
    [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr handle);
    [DllImport("advapi32.dll")] static extern uint LsaEnumerateAccountRights(IntPtr policy, byte[] sid, out IntPtr rights, out uint count);
    [DllImport("advapi32.dll")] static extern uint LsaFreeMemory(IntPtr memory);

    public static int Check(System.Net.NetworkCredential credential) {
        IntPtr token;
        if (!LogonUser(credential.UserName, credential.Domain, credential.Password, 4, 0, out token))
            return Marshal.GetLastWin32Error();
        CloseHandle(token);
        return 0;
    }
    static void ThrowIfFailed(uint status) {
        if (status != 0) throw new Win32Exception((int)LsaNtStatusToWinError(status));
    }
    public static bool SetRight(SecurityIdentifier identifier, bool enable) {
        const string right = "SeBatchLogonRight";
        byte[] sid = new byte[identifier.BinaryLength];
        identifier.GetBinaryForm(sid, 0);
        var attr = new Attributes();
        attr.Length = (uint)Marshal.SizeOf(typeof(Attributes));
        IntPtr policy;
        ThrowIfFailed(LsaOpenPolicy(IntPtr.Zero, ref attr, 0x810, out policy));
        try {
            IntPtr rights;
            uint count;
            uint status = LsaEnumerateAccountRights(policy, sid, out rights, out count);
            bool present = false;
            if (status == 0) {
                try {
                    for (int i = 0; i < count; ++i) {
                        var item = (LsaString)Marshal.PtrToStructure(IntPtr.Add(rights, i * Marshal.SizeOf(typeof(LsaString))), typeof(LsaString));
                        if (Marshal.PtrToStringUni(item.Buffer, item.Length / 2) == right) present = true;
                    }
                } finally { LsaFreeMemory(rights); }
            } else if (LsaNtStatusToWinError(status) != 2) { ThrowIfFailed(status); }
            if (present == enable) return false;
            var value = new LsaString { Length=(ushort)(right.Length*2), MaximumLength=(ushort)((right.Length+1)*2), Buffer=Marshal.StringToHGlobalUni(right) };
            try {
                ThrowIfFailed(enable ? LsaAddAccountRights(policy, sid, ref value, 1) : LsaRemoveAccountRights(policy, sid, 0, ref value, 1));
            } finally { Marshal.FreeHGlobal(value.Buffer); }
            return true;
        } finally { LsaClose(policy); }
    }
}
'@
