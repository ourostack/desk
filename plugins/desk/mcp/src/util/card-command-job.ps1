$ErrorActionPreference = "Stop"
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new("DeskCardCommand"), [Reflection.Emit.AssemblyBuilderAccess]::Run)
$builder = $assembly.DefineDynamicModule("DeskCardCommand").DefineType("DeskCardCommandJob", [Reflection.TypeAttributes]"Public, Class")
foreach ($call in @(
    @("CreateJobObjectW", [IntPtr], [Type[]]@([IntPtr], [IntPtr])),
    @("SetInformationJobObject", [bool], [Type[]]@([IntPtr], [int], [IntPtr], [int])),
    @("AssignProcessToJobObject", [bool], [Type[]]@([IntPtr], [IntPtr])),
    @("GetCurrentProcess", [IntPtr], [Type[]]@()))) {
  $method = $builder.DefinePInvokeMethod($call[0], "kernel32.dll", [Reflection.MethodAttributes]"Public, Static, PinvokeImpl", [Reflection.CallingConventions]::Standard, $call[1], $call[2], [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
  $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
}
$kernel = $builder.CreateType()
$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$limits = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
[Runtime.InteropServices.Marshal]::Copy([byte[]]::new($size), 0, $limits, $size)
# No breakaway flags: Git's hooks remain in this job even when libuv's nested job lets them out.
[Runtime.InteropServices.Marshal]::WriteInt32($limits, 16, 0x2000)
$job = $kernel::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
if ($job -eq [IntPtr]::Zero) { throw "Desk could not create command custody; Git was not started." }
if (-not $kernel::SetInformationJobObject($job, 9, $limits, $size)) { throw "Desk could not contain the command; Git was not started." }
if (-not $kernel::AssignProcessToJobObject($job, $kernel::GetCurrentProcess())) { throw "Desk could not enter command custody; Git was not started." }
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $env:DESK_CARD_COMMAND_NODE
$start.Arguments = '"' + $env:DESK_CARD_COMMAND_CHILD + '" "' + $env:DESK_CARD_COMMAND_FILE + '"'
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.EnvironmentVariables["DESK_CARD_COMMAND_OWNER"] = [string]$PID
foreach ($name in "DESK_CARD_COMMAND_NODE", "DESK_CARD_COMMAND_CHILD", "DESK_CARD_COMMAND_FILE") { $start.EnvironmentVariables.Remove($name) }
$child = [Diagnostics.Process]::Start($start)
$stdout = $child.StandardOutput.ReadToEndAsync()
$stderr = $child.StandardError.ReadToEndAsync()
$child.StandardInput.Write([Console]::In.ReadToEnd())
$child.StandardInput.Close()
$child.WaitForExit()
[Console]::Out.Write($stdout.GetAwaiter().GetResult())
[Console]::Error.Write($stderr.GetAwaiter().GetResult())
exit $child.ExitCode
