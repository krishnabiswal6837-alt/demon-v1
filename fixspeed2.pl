use strict; my $p=$ARGV[0]; local $/; open my $fh,'<',$p or die $!; my $s=<$fh>; close $fh;
# make reply almost instant
$s =~ s/await sock\.presenceSubscribe\(from\)\.catch\(\(\) => \{\}\);\n\s*await sock\.sendPresenceUpdate\('composing', from\)\.catch\(\(\) => \{\}\);\n\s*await new Promise\(r => setTimeout\(r, 20\)\);\n\s*await sock\.sendMessage\(from, \{ text, \.\.\.options \}\);\n\s*await sock\.sendPresenceUpdate\('paused', from\)\.catch\(\(\) => \{\}\);/await sock.sendMessage(from, { text, ...options });/g;
# also speed up command pre-delay
$s =~ s/await new Promise\(r => setTimeout\(r, 350\)\);/await new Promise(r => setTimeout(r, 20));/g;
open my $o,'>',$p or die $!; print $o $s; close $o; print "ok\n";
