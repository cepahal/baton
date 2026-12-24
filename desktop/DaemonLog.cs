using System;
using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;

namespace BatonDesktop {
    public static class DaemonLog {
        const int FatalLevel = 60;

        public static string FatalMessage(string file, int processId) {
            string message = null;
            try {
                using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(stream)) {
                    string line;
                    while ((line = reader.ReadLine()) != null) message = FatalIn(line, processId) ?? message;
                }
            } catch (IOException) {
            } catch (UnauthorizedAccessException) {
            }
            return message;
        }

        static string FatalIn(string line, int processId) {
            if (!line.StartsWith("{\"level\":" + FatalLevel + ",")) return null;
            try {
                var record = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(line);
                object pid, err, message;
                if (!record.TryGetValue("pid", out pid) || !(pid is int) || (int)pid != processId) return null;
                var error = record.TryGetValue("err", out err) ? err as Dictionary<string, object> : null;
                if (error != null && error.TryGetValue("message", out message)) return message as string;
                return record.TryGetValue("msg", out message) ? message as string : null;
            } catch (ArgumentException) {
                return null;
            } catch (InvalidOperationException) {
                return null;
            }
        }
    }
}
