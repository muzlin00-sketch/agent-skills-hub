<#
.SYNOPSIS
    Direct probe of the Blender MCP addon socket (bypasses the MCP server).
.DESCRIPTION
    Sends raw JSON commands to the "MCP for Blender" addon on 127.0.0.1:9876.
    This is the fastest way to tell "Blender side is not up" apart from
    "the MCP server side is not up": if ping answers here but MCP calls fail,
    the problem is on the client/server side, not in Blender.
.EXAMPLE
    pwsh -NoProfile -File probe_blender.ps1
.EXAMPLE
    pwsh -NoProfile -File probe_blender.ps1 -Port 9877 -NoMutate
#>
param(
    [int]$Port = 9876,
    [int]$ConnectRetries = 12,
    # Skip the cube-creating command; do read-only checks only.
    [switch]$NoMutate
)

function Invoke-BlenderCmd {
    param([hashtable]$Command, [int]$TimeoutMs = 15000)

    $client = New-Object System.Net.Sockets.TcpClient
    $client.Connect('127.0.0.1', $Port)
    $stream = $client.GetStream()
    $stream.ReadTimeout = $TimeoutMs
    $json = ($Command | ConvertTo-Json -Compress -Depth 10)
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()

    $buf = New-Object byte[] 65536
    $sb = New-Object Text.StringBuilder
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        try { $n = $stream.Read($buf, 0, $buf.Length) } catch { break }
        if ($n -le 0) { break }
        [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $n))
        try { $null = $sb.ToString() | ConvertFrom-Json; break } catch { }
    }
    $client.Close()
    return $sb.ToString()
}

$ready = $false
for ($i = 1; $i -le $ConnectRetries; $i++) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $c.Connect('127.0.0.1', $Port); $c.Close(); $ready = $true; break
    } catch { Start-Sleep -Milliseconds 500 }
}
Write-Output "port_listening=$ready  (port $Port, $i attempt(s))"

if (-not $ready) {
    Write-Output 'NOT LISTENING: start Blender with a GUI (the addon refuses headless/-b mode).'
    Write-Output 'If it is already running, check for a port conflict: netstat -ano | findstr ' + $Port
    exit 2
}

Write-Output '--- ping ---'
Invoke-BlenderCmd @{ type = 'ping'; params = @{} }

if (-not $NoMutate) {
    Write-Output ''
    Write-Output '--- execute_code: add a cube (mutates the scene) ---'
    Invoke-BlenderCmd @{
        type   = 'execute_code'
        params = @{ code = "import bpy`nbpy.ops.mesh.primitive_cube_add(size=2, location=(0,0,0))`nprint('CUBE_ADDED', bpy.context.active_object.name)" }
    }
}

Write-Output ''
Write-Output '--- get_scene_info ---'
Invoke-BlenderCmd @{ type = 'get_scene_info'; params = @{} }
