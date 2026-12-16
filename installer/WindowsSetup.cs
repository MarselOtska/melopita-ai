using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class WindowsSetup
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
        string lParam, uint flags, uint timeout, out UIntPtr result);

    [STAThread]
    private static int Main(string[] args)
    {
        bool quiet = args.Length == 1 && args[0].Equals("/quiet", StringComparison.OrdinalIgnoreCase);
        try
        {
            if (!quiet && args.Length != 0)
                throw new ArgumentException("Usage: MELOPITA-Setup.exe [/quiet]");

            string home = Environment.GetEnvironmentVariable("CARGO_HOME");
            if (String.IsNullOrEmpty(home))
                home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cargo");
            string root = Path.GetPathRoot(home);
            if (String.IsNullOrEmpty(root) || root.Length < 3 || root.EndsWith(":"))
                throw new IOException("CARGO_HOME must be an absolute directory.");
            string bin = Path.GetFullPath(Path.Combine(home, "bin"));
            if (bin.Contains(";")) throw new IOException("The installation directory must fit in one PATH entry.");
            string destination = Path.Combine(bin, "melopita.exe");

            using (var mutex = new Mutex(false, @"Local\MELOPITA-CLI-Setup"))
            {
                try { mutex.WaitOne(); }
                catch (AbandonedMutexException) { /* The previous installer exited. */ }
                try
                {
                    Directory.CreateDirectory(bin);
                    InstallBinary(destination);
                    AddToUserPath(bin);
                }
                finally { mutex.ReleaseMutex(); }
            }
            if (!quiet)
                MessageBox.Show("Installed " + destination + "\n\nOpen a new terminal and run melopita --version."
                    + "\nRun melopita init to configure Claude Code and Codex.", "MELOPITA CLI");
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            if (!quiet) MessageBox.Show(error.Message, "MELOPITA CLI", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void InstallBinary(string destination)
    {
        var setup = Assembly.GetExecutingAssembly();
        // Keep the verified file open through the copy, denying writes and replacement.
        using (var digest = setup.GetManifestResourceStream("melopita.sha256"))
        using (var payload = digest == null ? setup.GetManifestResourceStream("melopita.exe")
            : File.OpenRead(Path.Combine(Path.GetDirectoryName(setup.Location), "melopita.exe")))
        {
            if (payload == null) throw new InvalidDataException("The installer has no CLI payload.");
            if (digest != null || File.Exists(destination))
            {
                using (var sha = SHA256.Create())
                {
                    var hash = sha.ComputeHash(payload);
                    if (digest != null)
                    {
                        using (var reader = new StreamReader(digest))
                            if (BitConverter.ToString(hash).Replace("-", "") != reader.ReadToEnd())
                                throw new InvalidDataException("The bundled CLI does not match the installer.");
                    }
                    if (File.Exists(destination))
                    {
                        using (var current = File.OpenRead(destination))
                            if (sha.ComputeHash(current).SequenceEqual(hash)) return;
                    }
                }
                payload.Position = 0;
            }
            string staging = Path.Combine(Path.GetDirectoryName(destination), Path.GetRandomFileName());
            var stagedFile = new FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            try
            {
                using (stagedFile)
                {
                    payload.CopyTo(stagedFile);
                    stagedFile.Flush(true);
                }
                if (File.Exists(destination)) File.Replace(staging, destination, null);
                else File.Move(staging, destination);
            }
            catch (IOException error)
            {
                throw new IOException("Could not install " + destination
                    + ". If MELOPITA is running, close its listeners and retry. " + error.Message, error);
            }
            finally { File.Delete(staging); }
        }
    }

    private static void AddToUserPath(string bin)
    {
        using (var key = Registry.CurrentUser.CreateSubKey("Environment"))
        {
            // Read unexpanded text so existing entries such as %USERPROFILE% survive.
            object value = key.GetValue("Path", null, RegistryValueOptions.DoNotExpandEnvironmentNames);
            var kind = value == null ? RegistryValueKind.ExpandString : key.GetValueKind("Path");
            if (kind != RegistryValueKind.String && kind != RegistryValueKind.ExpandString)
                throw new InvalidDataException("The user PATH is not a string.");
            string path = (string)value ?? "";
            string updated = PathWithBin(path, kind, bin);
            if (updated == path) return;
            key.SetValue("Path", updated, kind);
        }
        UIntPtr result;
        SendMessageTimeout(new IntPtr(0xffff), 0x001a, UIntPtr.Zero, "Environment", 2, 1000, out result);
    }

    private static string PathWithBin(string path, RegistryValueKind kind, string bin)
    {
        string effective = kind == RegistryValueKind.ExpandString ? Environment.ExpandEnvironmentVariables(path) : path;
        if (effective.Split(';').Any(entry => String.Equals(
            entry.Trim().Trim('"').TrimEnd('\\', '/').Replace('/', '\\'), bin, StringComparison.OrdinalIgnoreCase))) return path;
        return path.Length == 0 ? bin : bin + ";" + path;
    }
}
