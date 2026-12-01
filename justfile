safari-build:
    ./safari/sync-extension.sh

safari: safari-install
    open "/Applications/Just Transcribe.app"

safari-install notary_profile="":
    ./safari/sync-extension.sh "{{notary_profile}}"
    ditto "safari/Just Transcribe/build/Build/Products/Release/Just Transcribe.app" "/Applications/Just Transcribe.app"
    codesign --verify --deep --strict "/Applications/Just Transcribe.app"
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$(pwd)/safari/Just Transcribe/build/Build/Products/Release/Just Transcribe.app"
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "/Applications/Just Transcribe.app"

safari-check:
    ./safari/check-build.sh
